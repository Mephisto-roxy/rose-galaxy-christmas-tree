'use strict';

let cv;
let landmarker;
let canvas;
let context;
let engine;

async function prepare() {
  try {
    importScripts('./browser_gesture.js', './vendor/opencv-4.10.0.js');
    cv = self.cv;
    while (typeof cv.Mat !== 'function') {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    self.Module = undefined;
    const { FilesetResolver, HandLandmarker } = await import('./vendor/tasks-vision-1.5.0/vision_bundle.mjs');
    const fileset = await FilesetResolver.forVisionTasks(
      new URL('./vendor/tasks-vision-1.5.0/wasm', self.location.href).href,
    );
    landmarker = await HandLandmarker.createFromOptions(fileset, {
      baseOptions: {
        modelAssetPath: new URL('./models/hand_landmarker.task', self.location.href).href,
        delegate: 'CPU',
      },
      runningMode: 'VIDEO',
      numHands: 2,
    });
    canvas = new OffscreenCanvas(1, 1);
    context = canvas.getContext('2d');
    if (!context) throw new Error('2D canvas unavailable');
    const { GestureEngine, SingleFingerHeartRule } = self.BrowserGesture;
    engine = new GestureEngine(new SingleFingerHeartRule());
    postMessage({ type: 'prepared' });
  } catch {
    postMessage({
      type: 'error',
      code: 'model_load_failed',
      message: '本地识别组件或模型加载失败。请检查 gesture/vendor 和 gesture/models 中的文件，再点手势开关重试',
    });
  }
}

function recognize(frame) {
  const { data, width, height, now, epoch } = frame;
  let source;
  let mirrored;
  let gray;
  try {
    source = cv.matFromImageData(new ImageData(data, width, height));
    mirrored = new cv.Mat();
    gray = new cv.Mat();
    cv.flip(source, mirrored, 1);
    cv.cvtColor(mirrored, gray, cv.COLOR_RGBA2GRAY);
    const validFrame = cv.countNonZero(gray) > 0;
    let hands = [];
    if (validFrame) {
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      context.putImageData(new ImageData(new Uint8ClampedArray(mirrored.data), width, height), 0, 0);
      const result = landmarker.detectForVideo(canvas, now);
      hands = result.landmarks.map((landmarks, index) => {
        const category = result.handedness[index]?.[0];
        return {
          landmarks: landmarks.map(({ x, y, z }) => [x, y, z]),
          handedness: category?.categoryName,
          score: category?.score,
        };
      });
    }
    engine.update(hands, now / 1000, width / height);
    const skeleton = hands.map(hand => hand.landmarks.map(([x, y]) => [x, y]));
    postMessage({
      type: 'result', validFrame, epoch, frameAt: now,
      width, height, aspect: width / height, skeleton, state: engine.snapshot(),
    });
  } catch {
    postMessage({
      type: 'error',
      code: 'inference_failed',
      message: '本地手势识别中断，请点手势开关重试',
    });
  } finally {
    source?.delete();
    mirrored?.delete();
    gray?.delete();
  }
}

addEventListener('message', ({ data }) => {
  if (!engine) return;
  if (data.type === 'reset') engine.reset();
  if (data.type === 'frame') recognize(data);
});

void prepare();
