import { FingertipTracker, fingerSamplesRequired, range, screenPosition, smoothPosition } from './tracking.mjs';
import { createHandLandmarker, indexTip } from './landmarker.mjs';

const video = document.querySelector('video');
const overlay = document.querySelector('canvas');
const drawing = overlay.getContext('2d');
const cameraButton = document.querySelector('#camera');
const pointerButton = document.querySelector('#pointer');
const calibrateButton = document.querySelector('#calibrate');
const placeholder = document.querySelector('#placeholder');
const status = document.querySelector('#status');
const hint = document.querySelector('#hint');
const token = document.querySelector('meta[name="pointer-token"]').content;
const client = crypto.randomUUID();

const width = 240;
const height = 180;
overlay.width = width * 2;
overlay.height = height * 2;
const sampler = document.createElement('canvas');
sampler.width = width;
sampler.height = height;
const pixels = sampler.getContext('2d', { willReadFrequently: true });

let stream;
let capture;
let tracker;
let landmarker;
let cancelFrame;
let calibrationAt;
let lastSampleAt = -Infinity;
let lastFrame = -1;
let lastInferenceAt = -Infinity;
let enabled = false;
let requests = Promise.resolve();
let requestCount = 0;
let checkingState = false;
let dwellAvailable = true;
let controlSession = 0;
let lastTip;
let smoothed;
let lastPointerAt;
let consecutive = 0;
const guide = { x: 0.26, y: 0.59, radius: 0.065 };

function describe(title, details) {
  if (status.textContent !== title) status.textContent = title;
  if (hint.textContent !== details) hint.textContent = details;
}

function setPointer(active) {
  const wasEnabled = enabled;
  enabled = active;
  controlSession += 1;
  smoothed = undefined;
  lastPointerAt = undefined;
  consecutive = 0;
  if (!active && wasEnabled) void sendPointer('pause').catch(() => {});
  pointerButton.textContent = active ? 'Pause pointer' : 'Enable pointer';
  if (landmarker || tracker?.fingerProfile) {
    describe(active ? 'Looking for your finger' : 'Pointer paused',
      active ? 'Raise your index finger in the camera view.' : 'Enable the pointer when you are ready.');
  }
}

function calibrate() {
  setPointer(false);
  pointerButton.disabled = true;
  calibrateButton.disabled = true;
  tracker = new FingertipTracker(width, height);
  lastTip = undefined;
  lastSampleAt = -Infinity;
  calibrationAt = performance.now() + 2500;
  describe('Offline background calibration', 'Lower your hand and stay still. Keep the camera and background steady.');
}

async function startTracking(cameraStream) {
  describe('Loading hand model', 'HandNet will use offline calibration if the model cannot download.');
  let timer;
  let timedOut = false;
  const load = createHandLandmarker().then((model) => {
    if (timedOut || stream !== cameraStream) {
      model.close();
      return null;
    }
    return model;
  });
  const timeout = new Promise((done) => {
    timer = setTimeout(() => {
      timedOut = true;
      done(null);
    }, 9500);
  });

  let model;
  try {
    model = await Promise.race([load, timeout]);
  } catch (error) {
    console.warn('Hand model could not load.', error);
  } finally {
    clearTimeout(timer);
  }
  if (stream !== cameraStream) return;

  if (model) {
    landmarker = model;
    calibrateButton.hidden = true;
    pointerButton.disabled = false;
    describe('Hand model ready', 'Raise your index finger and select Enable pointer.');
  } else {
    calibrate();
  }
  scheduleFrame(cameraStream);
}

function draw(tip) {
  if (document.hidden) return;
  const w = overlay.width;
  const h = overlay.height;
  drawing.clearRect(0, 0, w, h);
  if (tracker && tracker.samples < 12) return;

  drawing.strokeStyle = '#96f2d3';
  drawing.lineWidth = 1.5;
  drawing.setLineDash([4, 5]);
  drawing.strokeRect(range.left * w, range.top * h, (range.right - range.left) * w, (range.bottom - range.top) * h);
  drawing.setLineDash([]);
  if (tracker && !tracker.fingerProfile) {
    drawing.beginPath();
    drawing.arc((1 - guide.x) * w, guide.y * h, guide.radius * w, 0, Math.PI * 2);
    drawing.lineWidth = 2;
    drawing.stroke();
  }
  if (!tip) return;

  drawing.beginPath();
  drawing.arc((1 - tip.x) * w, tip.y * h, 7, 0, Math.PI * 2);
  drawing.lineWidth = 2;
  drawing.fillStyle = '#102721';
  drawing.fill();
  drawing.stroke();
}

function sendPointer(action, position) {
  requestCount += 1;
  const result = requests.then(() => {
    if (action === 'move' && !enabled) return null;
    return fetch('/pointer', {
      method: 'POST',
      headers: {
        'X-HandNet-Token': token,
        'X-HandNet-Client': client,
        'X-HandNet-Action': action,
        ...(position ? { 'X-HandNet-Position': `${position.x},${position.y}` } : {}),
      },
      keepalive: action === 'pause',
      signal: AbortSignal.timeout(700),
    });
  });
  requests = result.catch(() => {}).finally(() => { requestCount -= 1; });
  return result;
}

async function movePointer(position) {
  const session = controlSession;
  try {
    const response = await sendPointer('move', position);
    if (!response || session !== controlSession) return;
    if (response.ok) {
      dwellAvailable = response.headers.get('X-HandNet-Dwell') === 'available';
      return;
    }
    setPointer(false);
    if (response.status !== 409) {
      describe('Pointer unavailable', 'Check that the HandNet launcher is still running, then try Enable pointer.');
    }
  } catch {
    if (session === controlSession) {
      setPointer(false);
      describe('Pointer unavailable', 'Check that the HandNet launcher is still running, then try Enable pointer.');
    }
  }
}

async function checkPointerState() {
  if (!enabled || checkingState) return;
  checkingState = true;
  const session = controlSession;
  try {
    const response = await fetch('/ready', {
      headers: { 'X-HandNet-Client': client },
      signal: AbortSignal.timeout(700),
    });
    if (session === controlSession && response.headers.get('X-HandNet-Pointer') !== 'active') setPointer(false);
  } catch {
    // Cursor requests also detect a lost connection. Keep this status check advisory.
  } finally {
    checkingState = false;
  }
}

function scheduleFrame(cameraStream, retryDelay = 0) {
  if (stream !== cameraStream) return;
  if (document.hidden && enabled && capture && !retryDelay) {
    // The camera frame itself paces this loop. Avoid a second timer between frames.
    let canceled = false;
    cancelFrame = () => { canceled = true; };
    void capture.grabFrame().then((bitmap) => {
      if (canceled) {
        bitmap.close();
        return;
      }
      cancelFrame = undefined;
      try {
        if (enabled && document.hidden) processFrame(bitmap, performance.now());
      } finally {
        bitmap.close();
        scheduleFrame(cameraStream);
      }
    }, () => {
      if (canceled) return;
      cancelFrame = undefined;
      scheduleFrame(cameraStream, 40);
    });
  } else if (document.hidden) {
    const timer = setTimeout(() => {
      cancelFrame = undefined;
      if (stream !== cameraStream) return;
      if (enabled) processVideo(performance.now());
      scheduleFrame(cameraStream);
    }, enabled ? (retryDelay || 25) : 250);
    cancelFrame = () => clearTimeout(timer);
  } else {
    const animation = requestAnimationFrame((now) => {
      cancelFrame = undefined;
      if (stream !== cameraStream) return;
      processVideo(now);
      scheduleFrame(cameraStream);
    });
    cancelFrame = () => cancelAnimationFrame(animation);
  }
}

function processVideo(now) {
  if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || lastFrame === video.currentTime) return;
  lastFrame = video.currentTime;
  processFrame(video, now);
}

function processFrame(source, now) {
  if (landmarker) {
    try {
      lastInferenceAt = Math.max(now, lastInferenceAt + 0.1);
      const result = landmarker.detectForVideo(source, lastInferenceAt);
      const aspectRatio = (source.videoWidth || source.width) / (source.videoHeight || source.height);
      updatePointer(indexTip(result, aspectRatio), now);
      return;
    } catch (error) {
      console.warn('Hand model stopped. Using offline calibration.', error);
      landmarker.close();
      landmarker = undefined;
      calibrateButton.hidden = false;
      calibrate();
    }
  }

  pixels.drawImage(source, 0, 0, width, height);
  const image = pixels.getImageData(0, 0, width, height).data;

  if (tracker.samples < 12) {
    if (now >= calibrationAt) tracker.addBackgroundSample(image);
    if (tracker.samples === 12) {
      calibrateButton.disabled = false;
      describe('Calibrating your finger', 'Hold your raised index fingertip inside the circle and tilt it slightly as it samples.');
    }
    draw(null);
    return;
  }

  if (!tracker.fingerProfile) {
    const tip = tracker.findTip(image, guide);
    const inGuide = tip && Math.hypot(tip.x - guide.x, (tip.y - guide.y) * height / width) <= guide.radius;
    if (inGuide && now - lastSampleAt >= 80) {
      lastSampleAt = now;
      tracker.addFingerSample(image, tip);
      if (tracker.fingerProfile) {
        pointerButton.disabled = false;
        describe('Offline tracker ready', 'Raise your index finger and select Enable pointer.');
      } else {
        status.textContent = `Calibrating your finger (${tracker.fingerSamples.length}/${fingerSamplesRequired})`;
      }
    }
    draw(inGuide ? tip : null);
    return;
  }

  updatePointer(tracker.findTip(image, lastTip), now);
}

function updatePointer(tip, now) {
  lastTip = tip;
  draw(tip);
  if (!enabled) return;
  if (!tip) {
    if (smoothed) void sendPointer('cancel').catch(() => {});
    consecutive = 0;
    smoothed = undefined;
    lastPointerAt = undefined;
    describe('Looking for your finger', 'Raise your index finger in the camera view.');
    return;
  }

  consecutive += 1;
  if (consecutive < 3) return;
  describe('Pointer active', dwellAvailable ? 'Hold the cursor steady for 1.2 seconds to click.' : 'Windows could not open the click progress ring.');
  const elapsed = lastPointerAt === undefined ? undefined : now - lastPointerAt;
  smoothed = smoothPosition(smoothed, screenPosition(tip), elapsed);
  lastPointerAt = now;
  if (!requestCount) void movePointer(smoothed);
}

function stopCamera() {
  setPointer(false);
  cancelFrame?.();
  cancelFrame = undefined;
  stream?.getTracks().forEach((track) => track.stop());
  stream = undefined;
  capture = undefined;
  tracker = undefined;
  landmarker?.close();
  landmarker = undefined;
  lastTip = undefined;
  video.srcObject = null;
  lastFrame = -1;
  lastInferenceAt = -Infinity;
  drawing.clearRect(0, 0, overlay.width, overlay.height);
  placeholder.hidden = false;
  cameraButton.textContent = 'Start camera';
  pointerButton.disabled = true;
  calibrateButton.hidden = false;
  calibrateButton.disabled = true;
  describe('Camera off', 'Start the camera to track your index finger.');
}

cameraButton.addEventListener('click', async () => {
  if (stream) {
    stopCamera();
    return;
  }

  cameraButton.disabled = true;
  describe('Starting camera', 'Allow camera access if your browser asks.');
  try {
    const cameraStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
      audio: false,
    });
    stream = cameraStream;
    const track = cameraStream.getVideoTracks()[0];
    track.addEventListener('ended', stopCamera);
    if ('ImageCapture' in window) capture = new ImageCapture(track);
    video.srcObject = stream;
    await video.play();
    if (stream !== cameraStream) return;
    placeholder.hidden = true;
    cameraButton.textContent = 'Stop camera';
    void startTracking(cameraStream);
  } catch (error) {
    stopCamera();
    describe('Could not start camera', error.name === 'NotAllowedError'
      ? 'Allow camera access in your browser and Windows privacy settings, then try again.'
      : 'Check that a webcam is connected and available, then try again.');
  } finally {
    cameraButton.disabled = false;
  }
});

pointerButton.addEventListener('click', async () => {
  if (enabled) {
    setPointer(false);
    return;
  }
  const cameraStream = stream;
  pointerButton.disabled = true;
  try {
    const response = await sendPointer('arm');
    if (stream !== cameraStream) {
      if (response.ok) void sendPointer('pause').catch(() => {});
      return;
    }
    if (response.ok) setPointer(true);
    else if (response.status !== 409) describe('Pointer unavailable', 'Check that the HandNet launcher is still running, then try Enable pointer.');
  } catch {
    if (stream === cameraStream) describe('Pointer unavailable', 'Check that the HandNet launcher is still running, then try Enable pointer.');
  } finally {
    if (stream === cameraStream) pointerButton.disabled = false;
  }
});
calibrateButton.addEventListener('click', calibrate);
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && enabled) setPointer(false);
});
document.addEventListener('visibilitychange', () => {
  if (cancelFrame && stream) {
    cancelFrame();
    scheduleFrame(stream);
  }
  if (!document.hidden) void checkPointerState();
});
setInterval(checkPointerState, 750);
window.addEventListener('pagehide', stopCamera);
