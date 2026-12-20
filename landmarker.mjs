const runtime = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.32';
const model = 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

export async function createHandLandmarker() {
  const { FilesetResolver, HandLandmarker } = await import(`${runtime}/vision_bundle.mjs`);
  const files = await FilesetResolver.forVisionTasks(`${runtime}/wasm`);
  return HandLandmarker.createFromOptions(files, {
    baseOptions: { modelAssetPath: model, delegate: 'CPU' },
    runningMode: 'VIDEO',
    numHands: 1,
    minHandDetectionConfidence: 0.65,
    minHandPresenceConfidence: 0.65,
    minTrackingConfidence: 0.55,
  });
}

export function indexTip({ landmarks }, aspectRatio = 1) {
  const hand = landmarks[0];
  if (hand?.length !== 21) return null;
  const [base, middle, upper, tip] = hand.slice(5, 9);
  if (![base, middle, upper, tip].every((point) => Number.isFinite(point.x) && Number.isFinite(point.y))) return null;
  const distance = (a, b) => Math.hypot((a.x - b.x) * aspectRatio, a.y - b.y);
  const fingerLength = distance(base, middle) + distance(middle, upper) + distance(upper, tip);
  // Reject a curled index finger while allowing the hand to turn or tilt.
  if (fingerLength < 0.022 || distance(base, tip) < fingerLength * 0.72) return null;
  return { x: tip.x, y: tip.y };
}
