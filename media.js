// 動画の読み込み・1コマずつの読み出し・書き出し
import { FFmpeg } from "./vendor/ffmpeg/index.js";

const FFMPEG_CORE = "https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm";
let ffmpeg = null;
let log = [];

async function blobURL(url, type) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`動画処理の部品を読み込めませんでした(${res.status})`);
  return URL.createObjectURL(new Blob([await res.arrayBuffer()], { type }));
}

async function loadFFmpeg() {
  if (ffmpeg) return ffmpeg;
  const f = new FFmpeg();
  f.on("log", ({ message }) => { log.push(message); if (log.length > 400) log.shift(); });
  await f.load({
    coreURL: await blobURL(`${FFMPEG_CORE}/ffmpeg-core.js`, "text/javascript"),
    wasmURL: await blobURL(`${FFMPEG_CORE}/ffmpeg-core.wasm`, "application/wasm"),
  });
  ffmpeg = f;
  return f;
}

async function run(args) {
  log = [];
  const code = await ffmpeg.exec(args);
  if (code !== 0) console.warn(log.join("\n"));
  return code;
}
const remove = async (...names) => { for (const n of names) { try { await ffmpeg.deleteFile(n); } catch {} } };

// ---- mp4 の中身(各コマの場所・時刻)を読む ----
function parseMp4(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const type = (o) => String.fromCharCode(u8[o], u8[o + 1], u8[o + 2], u8[o + 3]);
  const boxes = (start, end) => {
    const out = {};
    for (let o = start; o + 8 <= end;) {
      let size = dv.getUint32(o), head = 8;
      if (size === 1) { size = Number(dv.getBigUint64(o + 8)); head = 16; }
      if (size === 0) size = end - o;
      if (size < head) break;
      out[type(o + 4)] ??= { start: o + head, end: Math.min(o + size, end) };
      o += size;
    }
    return out;
  };
  const dig = (...path) => path.reduce((b, name) => {
    const hit = boxes(b.start, b.end)[name];
    if (!hit) throw new Error("mp4の中身を読めませんでした");
    return hit;
  }, { start: 0, end: u8.length });

  // スマホの動画は、向きを「何度回して見せるか」の情報で持っていることが多い
  const tkhd = dig("moov", "trak", "tkhd").start, mx = tkhd + (u8[tkhd] === 1 ? 52 : 40);
  const turn = Math.round(Math.atan2(dv.getInt32(mx + 4), dv.getInt32(mx)) / (Math.PI / 2)) & 3; // 90度の何回分か
  const mdhd = dig("moov", "trak", "mdia", "mdhd").start;
  const timescale = dv.getUint32(mdhd + (u8[mdhd] === 1 ? 20 : 12));
  const stblBox = dig("moov", "trak", "mdia", "minf", "stbl");
  const stbl = boxes(stblBox.start, stblBox.end);

  // コーデックの情報
  const entry = stbl.stsd.start + 8;
  const fourcc = type(entry + 4);
  const codedWidth = dv.getUint16(entry + 32), codedHeight = dv.getUint16(entry + 34);
  const [width, height] = turn & 1 ? [codedHeight, codedWidth] : [codedWidth, codedHeight]; // 見た目の縦横
  const conf = boxes(entry + 86, entry + dv.getUint32(entry));
  let codec = null, description = null;
  const hex = (n) => n.toString(16).padStart(2, "0");
  if (conf.avcC) {
    description = u8.slice(conf.avcC.start, conf.avcC.end);
    codec = "avc1." + hex(description[1]) + hex(description[2]) + hex(description[3]);
  } else if (conf.hvcC) {
    description = u8.slice(conf.hvcC.start, conf.hvcC.end);
    const compat = new DataView(description.buffer).getUint32(2);
    let rev = 0;
    for (let i = 0; i < 32; i++) if (compat & (1 << i)) rev |= 1 << (31 - i);
    codec = `hvc1.${description[1] & 31}.${(rev >>> 0).toString(16)}.${description[1] & 32 ? "H" : "L"}${description[12]}.B0`;
  }

  const table = (b, f) => { const n = dv.getUint32(b.start + 4); for (let i = 0; i < n; i++) f(b.start + 8, i); };
  const sizes = [];
  const fixed = dv.getUint32(stbl.stsz.start + 4), count = dv.getUint32(stbl.stsz.start + 8);
  for (let i = 0; i < count; i++) sizes.push(fixed || dv.getUint32(stbl.stsz.start + 12 + i * 4));
  const chunks = [];
  if (stbl.stco) table(stbl.stco, (o, i) => chunks.push(dv.getUint32(o + i * 4)));
  else table(stbl.co64, (o, i) => chunks.push(Number(dv.getBigUint64(o + i * 8))));
  const stsc = [];
  table(stbl.stsc, (o, i) => stsc.push([dv.getUint32(o + i * 12), dv.getUint32(o + i * 12 + 4)]));
  const dts = [], deltas = new Map();
  let t = 0;
  table(stbl.stts, (o, i) => {
    const n = dv.getUint32(o + i * 8), d = dv.getUint32(o + i * 8 + 4);
    deltas.set(d, (deltas.get(d) || 0) + n);
    for (let k = 0; k < n; k++) { dts.push(t); t += d; }
  });
  const offsets = [];
  if (stbl.ctts) table(stbl.ctts, (o, i) => {
    const n = dv.getUint32(o + i * 8), d = dv.getInt32(o + i * 8 + 4);
    for (let k = 0; k < n; k++) offsets.push(d);
  });
  const keys = new Set();
  if (stbl.stss) table(stbl.stss, (o, i) => keys.add(dv.getUint32(o + i * 4) - 1));

  const samples = [];
  let s = 0;
  for (let c = 0, r = 0; c < chunks.length; c++) {
    while (r + 1 < stsc.length && stsc[r + 1][0] <= c + 1) r++;
    let o = chunks[c];
    for (let k = 0; k < stsc[r][1] && s < count; k++, s++) {
      samples.push({ offset: o, size: sizes[s], pts: dts[s] + (offsets[s] || 0), key: !stbl.stss || keys.has(s) });
      o += sizes[s];
    }
  }
  const pts = samples.map((x) => x.pts).sort((a, b) => a - b);
  const first = pts[0];
  for (const x of samples) x.time = (x.pts - first) / timescale;
  // いちばん多いコマ間隔を、この動画のコマ数(fps)とみなす
  let delta = [...deltas].sort((a, b) => b[1] - a[1])[0][0] || Math.round(timescale / 24);
  let rate = [timescale, delta];
  if (rate[0] / rate[1] > 60) rate = [60, 1];
  return {
    data: u8, samples, fourcc, codec, description, codedWidth, codedHeight, turn, width, height,
    times: pts.map((p) => (p - first) / timescale),
    duration: (pts[pts.length - 1] - first + delta) / timescale,
    rate, fps: rate[0] / rate[1],
  };
}

const extOf = (name) => (name.match(/\.[a-z0-9]+$/i) || [".mp4"])[0].toLowerCase();

export async function openMovie(file, onStatus) {
  onStatus("動画処理の部品を読み込んでいます(初回は約30MB)…");
  await loadFFmpeg();
  onStatus("動画を読んでいます…");
  const input = "input" + extOf(file.name);
  await ffmpeg.writeFile(input, new Uint8Array(await file.arrayBuffer()));
  try {
    const info = async (args) => {
      if (await run(args) !== 0) return null;
      const m = parseMp4(await ffmpeg.readFile("v.mp4"));
      if (!m.codec) return null;
      const { supported } = await VideoDecoder.isConfigSupported(decoderConfig(m)).catch(() => ({ supported: false }));
      return supported ? m : null;
    };
    let movie = await info(["-i", input, "-map", "0:v:0", "-c", "copy", "-an", "-movflags", "+faststart", "-y", "v.mp4"]).catch(() => null);
    if (!movie) {
      onStatus("読める形に変換しています(少し時間がかかります)…");
      movie = await info(["-i", input, "-map", "0:v:0", "-an", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "16", "-pix_fmt", "yuv420p", "-y", "v.mp4"]);
    }
    if (!movie) throw new Error("この動画は読み込めませんでした。mp4(H.264)の動画で試してください。");
    return movie;
  } finally {
    await remove(input, "v.mp4");
  }
}

const decoderConfig = (m) => ({ codec: m.codec, description: m.description, codedWidth: m.codedWidth, codedHeight: m.codedHeight });

// 全部のコマを順番に取り出し、正しい向き・見た目の縦横に描いた画(canvas)を onFrame に渡す。
// コマを直接切り取ると、機種によって縦横の数え方が違いつぶれることがあるため、いったん全体を描く
export async function eachFrame(movie, onFrame) {
  const page = new OffscreenCanvas(movie.width, movie.height), pen = page.getContext("2d", { alpha: false });
  const upright = (f) => {
    pen.setTransform(1, 0, 0, 1, movie.width / 2, movie.height / 2);
    pen.rotate(movie.turn * Math.PI / 2);
    pen.drawImage(f, -movie.codedWidth / 2, -movie.codedHeight / 2, movie.codedWidth, movie.codedHeight);
    return page;
  };
  const ready = [];
  let wake = null, failed = null, next = 0, flushing = false, done = false, index = 0;
  const poke = () => { const w = wake; wake = null; w?.(); };
  const dec = new VideoDecoder({
    output: (f) => { ready.push(f); poke(); },
    error: (e) => { failed = e; poke(); },
  });
  dec.ondequeue = poke;
  dec.configure(decoderConfig(movie));
  try {
    for (;;) {
      if (failed) throw failed;
      while (next < movie.samples.length && dec.decodeQueueSize < 8 && ready.length < 4) {
        const s = movie.samples[next++];
        dec.decode(new EncodedVideoChunk({
          type: s.key ? "key" : "delta",
          timestamp: Math.round(s.time * 1e6),
          data: movie.data.subarray(s.offset, s.offset + s.size),
        }));
      }
      if (ready.length) {
        const f = ready.shift();
        try { await onFrame(upright(f), index++); } finally { f.close(); }
        continue;
      }
      if (next >= movie.samples.length) {
        if (done) break;
        if (!flushing) { flushing = true; dec.flush().then(() => { done = true; poke(); }, (e) => { failed = e; poke(); }); }
      }
      await new Promise((r) => { wake = r; });
    }
  } finally {
    ready.forEach((f) => f.close());
    if (dec.state !== "closed") dec.close();
  }
  return index;
}

// cuts: [{a, b, ...}] (使うカットだけ)。draw(ctx, frame, cut, p) が縦の画を描く
export async function exportMovie(movie, file, cuts, size, draw, onProgress) {
  const { fps, times } = movie;
  const canvas = new OffscreenCanvas(size.w, size.h);
  const ctx = canvas.getContext("2d", { alpha: false });
  ctx.imageSmoothingQuality = "high";
  const parts = [];
  let failed = null, wake = null, out = 0, cutIndex = 0;
  const poke = () => { const w = wake; wake = null; w?.(); };
  const enc = new VideoEncoder({
    output: (c) => { const d = new Uint8Array(c.byteLength); c.copyTo(d); parts.push(d); },
    error: (e) => { failed = e; poke(); },
  });
  enc.ondequeue = poke;
  const config = {
    codec: fps > 31 ? "avc1.64002a" : "avc1.640028", width: size.w, height: size.h,
    bitrate: 14_000_000, framerate: fps, avc: { format: "annexb" },
  };
  if (!(await VideoEncoder.isConfigSupported(config)).supported) throw new Error("このブラウザは動画の書き出しに対応していません。パソコンのChromeかEdgeで開いてください。");
  enc.configure(config);

  const timeAt = (i) => (i < times.length ? times[i] : movie.duration);
  let offset = 0; // 今のカットが、書き出し後の何秒から始まるか
  const total = cuts.reduce((s, c) => s + timeAt(c.b) - timeAt(c.a), 0);
  try {
    await eachFrame(movie, async (frame, i) => {
      while (cutIndex < cuts.length && i >= cuts[cutIndex].b) {
        offset += timeAt(cuts[cutIndex].b) - timeAt(cuts[cutIndex].a);
        cutIndex++;
      }
      const cut = cuts[cutIndex];
      if (!cut || i < cut.a) return;
      const until = offset + timeAt(i + 1) - timeAt(cut.a);
      let drawn = false;
      // コマの間隔がばらばらな動画でも音とずれないよう、一定間隔に並べ直す
      while (out / fps < until - 0.25 / fps) {
        if (!drawn) { draw(ctx, frame, cut, (i - cut.a) / Math.max(1, cut.b - cut.a - 1)); drawn = true; }
        const vf = new VideoFrame(canvas, { timestamp: Math.round(out / fps * 1e6), duration: Math.round(1e6 / fps) });
        enc.encode(vf, { keyFrame: out % Math.round(fps * 2) === 0 });
        vf.close();
        out++;
      }
      while (enc.encodeQueueSize > 6 && !failed) await new Promise((r) => { wake = r; });
      if (failed) throw failed;
      onProgress(Math.min(out / fps / total, 1));
    });
    await enc.flush();
    if (failed) throw failed;
  } finally {
    if (enc.state !== "closed") enc.close();
  }

  // 音をつけて mp4 にまとめる
  const input = "input" + extOf(file.name);
  await ffmpeg.writeFile("v.h264", new Uint8Array(await new Blob(parts).arrayBuffer()));
  await ffmpeg.writeFile(input, new Uint8Array(await file.arrayBuffer()));
  // 続いているカットは1つの区間にまとめ、音が切れる場所を減らす
  const spans = [];
  for (const c of cuts) {
    const last = spans[spans.length - 1];
    if (last && last.b === c.a) last.b = c.b; else spans.push({ a: c.a, b: c.b });
  }
  const F = 0.03;
  const filter = spans.map((s, i) => {
    const a = timeAt(s.a), b = timeAt(s.b), len = b - a;
    const fades = (s.a > 0 ? `,afade=t=in:d=${F}` : "") + (s.b < times.length ? `,afade=t=out:st=${Math.max(0, len - F).toFixed(4)}:d=${F}` : "");
    return `[1:a:0]atrim=${a.toFixed(4)}:${b.toFixed(4)},asetpts=PTS-STARTPTS${fades}[a${i}]`;
  }).join(";") + ";" + spans.map((_, i) => `[a${i}]`).join("") + `concat=n=${spans.length}:v=0:a=1[a]`;
  const video = ["-framerate", movie.rate.join("/"), "-f", "h264", "-i", "v.h264"];
  const tail = ["-c:v", "copy", "-movflags", "+faststart", "-y", "out.mp4"];
  try {
    await run(["-i", input]).catch(() => {}); // 音が入っているか調べる
    const hasAudio = log.some((l) => /Stream #.*Audio:/.test(l));
    const code = hasAudio
      ? await run([...video, "-i", input, "-filter_complex", filter, "-map", "0:v:0", "-map", "[a]", "-c:a", "aac", "-b:a", "192k", ...tail])
      : await run([...video, "-map", "0:v:0", ...tail]);
    if (code !== 0) throw new Error("動画をまとめられませんでした。");
    return new Blob([await ffmpeg.readFile("out.mp4")], { type: "video/mp4" });
  } finally {
    await remove("v.h264", input, "out.mp4");
  }
}
