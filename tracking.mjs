// Coordinates are in the mirrored preview. Leave room below the box for the palm.
export const range = { left: 0.43, right: 0.94, top: 0.32, bottom: 0.77 };
const screenEdgeMargin = 0.05;
export const fingerSamplesRequired = 18;
const clamp = (value) => Math.min(1, Math.max(0, value));

function mapAxis(value, start, end, endMargin = screenEdgeMargin) {
  const span = end - start;
  return clamp((value - start - span * screenEdgeMargin) / (span * (1 - screenEdgeMargin - endMargin)));
}

export function screenPosition(tip) {
  return {
    x: mapAxis(1 - tip.x, range.left, range.right),
    // Reach the bottom before the palm has to leave the webcam frame.
    y: mapAxis(tip.y, range.top, range.bottom, 0.18),
  };
}

export function smoothPosition(previous, position, elapsedMs = 1000 / 30) {
  const nominalFrameMs = 1000 / 30;
  const elapsed = Math.max(1, Math.min(100, elapsedMs));
  const blend = 1 - Math.pow(1 - 0.32, elapsed / nominalFrameMs);
  const smoothAxis = (from, to) => to === 0 || to === 1 ? to : from + (to - from) * blend;
  return previous ? {
    x: smoothAxis(previous.x, position.x),
    y: smoothAxis(previous.y, position.y),
  } : position;
}

export class FingertipTracker {
  constructor(width, height) {
    this.width = width;
    this.height = height;
    const pixels = width * height;
    this.background = new Float32Array(pixels * 3);
    this.mask = new Uint8Array(pixels);
    this.queue = new Int32Array(pixels);
    this.rowCounts = new Uint16Array(height);
    this.rowSums = new Uint32Array(height);
    this.samples = 0;
    this.fingerSamples = [];
  }

  fingerColor(frame, tip) {
    const channels = [[], [], []];
    const center = Math.round(tip.x * (this.width - 1));
    const top = Math.round(tip.y * (this.height - 1));
    for (let y = top; y <= Math.min(top + 7, this.height - 1); y += 1) {
      for (let x = Math.max(0, center - 2); x <= Math.min(center + 2, this.width - 1); x += 1) {
        const pixel = y * this.width + x;
        const red = frame[pixel * 4];
        const green = frame[pixel * 4 + 1];
        const blue = frame[pixel * 4 + 2];
        const change = Math.abs(red - this.background[pixel * 3])
          + Math.abs(green - this.background[pixel * 3 + 1]) + Math.abs(blue - this.background[pixel * 3 + 2]);
        if (change <= 90) continue;
        const sum = red + green + blue;
        channels[0].push((red - green) / Math.max(sum, 1));
        channels[1].push((green - blue) / Math.max(sum, 1));
        channels[2].push(sum / 3);
      }
    }
    if (channels[0].length < 6) return null;
    return channels.map((values) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]);
  }

  addFingerSample(frame, tip) {
    const color = this.fingerColor(frame, tip);
    if (!color) return;
    this.fingerSamples.push(color);
    if (this.fingerSamples.length < fingerSamplesRequired) return;

    const lower = [0.035, 0.035, 24];
    const upper = [0.035, 0.035, 42];
    this.fingerProfile = color.map((_, channel) => {
      const values = this.fingerSamples.map((sample) => sample[channel]).sort((a, b) => a - b);
      const median = values[Math.floor(values.length / 2)];
      return {
        min: Math.min(values[2], median - lower[channel]) - lower[channel] * 0.25,
        max: Math.max(values.at(-3), median + upper[channel]) + upper[channel] * 0.25,
      };
    });
  }

  matchesFinger(frame, tip) {
    if (!this.fingerProfile) return true;
    const color = this.fingerColor(frame, tip);
    return color?.every((value, channel) => {
      const { min, max } = this.fingerProfile[channel];
      return value >= min && value <= max;
    }) ?? false;
  }

  addBackgroundSample(frame) {
    this.samples += 1;
    for (let pixel = 0; pixel < this.mask.length; pixel += 1) {
      for (let channel = 0; channel < 3; channel += 1) {
        const index = pixel * 3 + channel;
        this.background[index] += (frame[pixel * 4 + channel] - this.background[index]) / this.samples;
      }
    }
  }

  findTip(frame, previousTip) {
    if (!this.samples) return null;
    const { width, height, background, mask, queue, rowCounts, rowSums } = this;
    for (let pixel = 0; pixel < mask.length; pixel += 1) {
      const red = Math.abs(frame[pixel * 4] - background[pixel * 3]);
      const green = Math.abs(frame[pixel * 4 + 1] - background[pixel * 3 + 1]);
      const blue = Math.abs(frame[pixel * 4 + 2] - background[pixel * 3 + 2]);
      mask[pixel] = red + green + blue > 90 ? 1 : 0;
    }

    let bestScore = -Infinity;
    let fingertip = null;
    for (let start = 0; start < mask.length; start += 1) {
      if (!mask[start]) continue;
      let size = 1;
      queue[0] = start;
      mask[start] = 0;
      for (let head = 0; head < size; head += 1) {
        const pixel = queue[head];
        const column = pixel % width;
        if (column && mask[pixel - 1]) {
          mask[pixel - 1] = 0;
          queue[size++] = pixel - 1;
        }
        if (column < width - 1 && mask[pixel + 1]) {
          mask[pixel + 1] = 0;
          queue[size++] = pixel + 1;
        }
        if (pixel >= width && mask[pixel - width]) {
          mask[pixel - width] = 0;
          queue[size++] = pixel - width;
        }
        if (pixel < mask.length - width && mask[pixel + width]) {
          mask[pixel + width] = 0;
          queue[size++] = pixel + width;
        }
      }

      if (size < (previousTip ? 18 : 140) || size > mask.length * 0.28) continue;
      rowCounts.fill(0);
      rowSums.fill(0);
      for (let index = 0; index < size; index += 1) {
        const pixel = queue[index];
        const row = Math.floor(pixel / width);
        rowCounts[row] += 1;
        rowSums[row] += pixel % width;
      }

      const top = rowCounts.findIndex((count) => count >= 3);
      const bottom = rowCounts.findLastIndex((count) => count >= 3);
      const span = bottom - top;
      const y = top / (height - 1);
      if (span < 3) continue;

      const tipDepth = Math.min(6, Math.floor(span / 6));
      let tipWidth = 0;
      let tipColumnSum = 0;
      let tipPixels = 0;
      let palmWidth = 0;
      for (let row = top; row <= top + tipDepth; row += 1) {
        tipWidth = Math.max(tipWidth, rowCounts[row]);
        tipColumnSum += rowSums[row];
        tipPixels += rowCounts[row];
      }

      const tipColumn = tipColumnSum / tipPixels;
      const x = tipColumn / (width - 1);
      const distance = previousTip ? Math.hypot(x - previousTip.x, y - previousTip.y) : Infinity;
      const score = previousTip ? -distance : size;
      if (score <= bestScore) continue;
      const candidate = { x, y };

      // Keep following a nearby tip when moving down takes the palm out of frame.
      if (bottom === height - 1 && span < height * 0.18 && distance < 0.085 && tipWidth >= 4) {
        let narrowRows = 0;
        for (let row = top; row <= bottom; row += 1) {
          const count = rowCounts[row];
          if (count >= 3 && count <= width * 0.1 && Math.abs(rowSums[row] / count - tipColumn) <= tipWidth) {
            narrowRows += 1;
          }
        }
        if (narrowRows >= (span + 1) * 0.75 && this.matchesFinger(frame, candidate)) {
          bestScore = score;
          fingertip = candidate;
          continue;
        }
      }

      if (size < 140 || span < 16) continue;

      // The tip should lead into a solid, narrow shaft above the palm.
      const shaftStart = top + tipDepth + 1;
      const shaftEnd = top + Math.min(13, Math.floor(span * 0.45));
      let shaftRows = 0;
      let shaftWidth = 0;
      for (let row = shaftStart; row <= shaftEnd; row += 1) {
        const count = rowCounts[row];
        if (count < 4 || Math.abs(rowSums[row] / count - tipColumn) > Math.max(5, tipWidth)) continue;
        shaftRows += 1;
        shaftWidth = Math.max(shaftWidth, count);
      }
      if (shaftRows < Math.max(2, (shaftEnd - shaftStart + 1) * 0.75)) continue;

      for (let row = shaftEnd + 1; row <= bottom; row += 1) {
        const count = rowCounts[row];
        if (count && Math.abs(rowSums[row] / count - tipColumn) > count * 0.55) continue;
        palmWidth = Math.max(palmWidth, rowCounts[row]);
      }

      const fingerWidth = Math.max(tipWidth, shaftWidth);
      if (fingerWidth > width * 0.1 || palmWidth < Math.max(13, fingerWidth * 1.55)) continue;
      if (!this.matchesFinger(frame, candidate)) continue;
      bestScore = score;
      fingertip = candidate;
    }

    return fingertip;
  }
}
