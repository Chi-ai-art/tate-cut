// 顔・人・動物・人形をAI(MediaPipe)で見つける。動画は送らず、AIの部品だけを読み込む
const LIB = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14";
const MODELS = "https://storage.googleapis.com/mediapipe-models/";
const LIVING = new Set(["person", "bird", "cat", "dog", "horse", "sheep", "cow", "elephant", "bear", "zebra", "giraffe", "teddy bear"]);
let ready = null;

async function load() {
  const { FilesetResolver, FaceDetector, ObjectDetector } = await import(LIB + "/vision_bundle.mjs");
  const files = await FilesetResolver.forVisionTasks(LIB + "/wasm");
  const face = await FaceDetector.createFromOptions(files, {
    baseOptions: { modelAssetPath: MODELS + "face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite" },
    runningMode: "IMAGE", minDetectionConfidence: 0.25,
  });
  const body = await ObjectDetector.createFromOptions(files, {
    baseOptions: { modelAssetPath: MODELS + "object_detector/efficientdet_lite0/float16/1/efficientdet_lite0.tflite" },
    runningMode: "IMAGE", scoreThreshold: 0.2, maxResults: 12, categoryAllowlist: [...LIVING],
  });
  return { face, body };
}

// thumbs: [{i, img}] → [{i, x, w, s}] (x: 中心の横位置0〜1、w: 横幅、s: 主役らしさ)
export async function findSubjects(thumbs, onProgress) {
  ready ??= load();
  const ai = await ready.catch((e) => { ready = null; throw e; });
  const canvas = document.createElement("canvas"), out = [];
  for (let k = 0; k < thumbs.length; k++) {
    const { i, img } = thumbs[k];
    canvas.width = img.width; canvas.height = img.height;
    canvas.getContext("2d", { willReadFrequently: true }).drawImage(img, 0, 0);
    const add = (list, weight) => {
      for (const d of list) {
        const b = d.boundingBox, w = b.width / img.width;
        if (w > 0.6 || w < 0.03) continue; // 画面いっぱいの箱や小さすぎる箱は、見まちがいが多い
        out.push({ i, x: (b.originX + b.width / 2) / img.width, w, s: weight * d.categories[0].score * Math.min(1.3, 0.5 + w * 3) * Math.min(1, Math.max(0.2, 1 - (w - 0.3) * 6)) }); // 枠に入らないほど大きい箱は弱める
      }
    };
    add(ai.face.detect(canvas).detections, 1.2);
    add(ai.body.detect(canvas).detections, 1);
    if (k % 4 === 0) { onProgress(k / thumbs.length); await new Promise((r) => setTimeout(r)); }
  }
  return out;
}
