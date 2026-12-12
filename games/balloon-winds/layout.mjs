import {createRandom} from '../../runtime/random-state.mjs';

export const CLOUD_W = 70;
export const CLOUD_H = 43;
const SLOT_W = CLOUD_W + 8;
const SLOT_H = CLOUD_H + 16;
export const PIN_W = 84;
export const PIN_H = 23;

export function balloonScale(width, height) {
  return Math.min(1, width / 430, height / 610);
}

// The basket hangs above the blue point. Only the labels can move independently.
export const basketLift = scale => 14 * scale + 16;

export function boardLayout(width, height) {
  const scale = balloonScale(width, height);
  const left = 64, right = width - left;
  const top = Math.ceil(154 * scale + basketLift(scale)) + 4, bottom = height - 66;
  const unit = Math.min(right - left, bottom - top) / 100;
  const project = ({x, y}, offset) => ({
    x: width / 2 + (x - 50) * unit + offset.x,
    y: (top + bottom) / 2 - (y - 50) * unit + offset.y,
  });
  function pan(offset, position, target) {
    const p = project(position, offset), t = project(target, offset);
    return {
      x: offset.x + Math.max(left - Math.min(p.x, t.x), Math.min(0, right - Math.max(p.x, t.x))),
      y: offset.y + Math.max(top - Math.min(p.y, t.y), Math.min(0, bottom - Math.max(p.y, t.y))),
    };
  }
  function frame(position, target, offset) {
    return {position: project(position, offset), target: project(target, offset)};
  }
  return {project, pan, frame, vector: ({x, y}) => ({x: x * unit, y: -y * unit})};
}

function intersects(a, b) {
  return Math.abs(a.x - b.x) < (a.w + b.w) / 2 && Math.abs(a.y - b.y) < (a.h + b.h) / 2;
}

export function placeCoordinatePins(position, star, width, scale) {
  const current = {x: position.x, y: position.y + 27};
  const target = {x: star.x, y: star.y + 27};
  const dx = star.x - position.x, dy = star.y - position.y;
  const spacing = PIN_W + 10;
  if (Math.abs(dx) >= spacing) return {current, target};

  if (Math.abs(dy) <= 18) {
    // Spread the two captions, keeping their order even at the board edges.
    const margin = (spacing + PIN_W) / 2 + 4;
    const mid = Math.max(margin, Math.min(width - margin, (position.x + star.x) / 2));
    const side = dx < 0 ? -1 : 1;
    current.x = mid - side * spacing / 2;
    target.x = mid + side * spacing / 2;
    current.y = target.y = Math.max(position.y, star.y) + 27;
  } else if (dy < -18 && dy > -154 * scale - basketLift(scale) - 45) {
    // A star above the basket may be over the fabric. Leave the pilot clear.
    const clearance = 44 * scale + PIN_W / 2 + 6;
    const side = dx < 0 ? -1 : 1;
    const x = position.x + side * Math.max(clearance, Math.abs(dx) + PIN_W / 2 + 19);
    target.x = x >= PIN_W / 2 + 4 && x <= width - PIN_W / 2 - 4
      ? x : position.x - side * clearance;
    target.y = star.y;
  } else if (dy > 18 && dy < 80) {
    // Keep both the current caption and its hearts away from the star below.
    const side = dx > 0 ? -1 : 1;
    const gap = PIN_W / 2 + 17;
    const x = position.x + side * gap;
    current.x = x >= PIN_W / 2 + 4 && x <= width - PIN_W / 2 - 4 ? x : star.x - side * gap;
    current.y = position.y - 2;
  }
  return {current, target};
}

function slotAxis(size, padding, gap) {
  const intervals = Math.floor((size - 2 * padding) / gap);
  return Array.from({length: intervals + 1}, (_, index) => padding + index * (size - 2 * padding) / intervals);
}

export function placeClouds(width, height, {position, target, serial, clouds, control}, previous = new Map()) {
  const scale = balloonScale(width, height);
  const pins = placeCoordinatePins(position, target, width, scale);
  const top = 154 * scale + basketLift(scale);
  const block = [
    {x: position.x, y: position.y - top / 2, w: 100 * scale + 10, h: top + 16},
    {x: target.x, y: target.y, w: 42, h: 42},
    {...pins.current, y: pins.current.y + 11, w: PIN_W + 12, h: 58},
    {...pins.target, w: PIN_W + 12, h: PIN_H + 12},
    ...(control ? [control] : []),
  ];
  const random = createRandom(serial, 3598);
  const xs = slotAxis(width, 40, Math.max(SLOT_W, Math.floor(width / 14)));
  const ys = slotAxis(height, 33, Math.max(SLOT_H, Math.floor(height / 15)));
  const slots = [];
  for (const y of ys) {
    for (const x of xs) {
      const slot = {x, y, w: SLOT_W, h: SLOT_H, tie: random() * 9000};
      if (!block.some(other => intersects(slot, other))) slots.push(slot);
    }
  }

  const result = new Map();
  for (const wind of clouds) {
    const old = previous.get(wind.id);
    const retained = old && slots.find(slot => slot.x === old.x && slot.y === old.y);
    if (!retained) continue;
    result.set(wind.id, retained);
    slots.splice(slots.indexOf(retained), 1);
  }

  for (const wind of clouds) {
    if (result.has(wind.id)) continue;
    const neighbors = [position, target, ...result.values()];
    let winner = -1;
    let best = -Infinity;
    for (const [index, slot] of slots.entries()) {
      const gap = Math.min(...neighbors.map(other => (slot.x - other.x) ** 2 + (slot.y - other.y) ** 2));
      const margin = Math.min(slot.x, width - slot.x, slot.y, height - slot.y);
      const score = Math.min(gap, 35000) + 51 * margin + slot.tie;
      if (score > best) { best = score; winner = index; }
    }
    if (winner === -1) throw Error('当前窗口放不下云朵');
    result.set(wind.id, slots.splice(winner, 1)[0]);
  }
  return result;
}
