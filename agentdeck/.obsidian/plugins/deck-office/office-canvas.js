'use strict';

const atlasLayout = require('./assets/actors.json');
// 图集按 4 倍逻辑分辨率导出，绘制时除以该倍率回到 48x56 的逻辑坐标系。
const ATLAS_SCALE = atlasLayout.scale || 1;
const TILE = 16;
const COLS = 19;
const ROWS = 12;
const WIDTH = TILE * COLS;
const HEIGHT = TILE * ROWS;
// 后备缓冲倍率上限，避免异常 DPR 或超大窗口撑爆内存。
const MAX_PIXEL_SCALE = 8;
const SPEED = 3.0;
const AMBLE = 1.45;
const PATROL_WAIT = 5;
const ACCEL = 8;
const STRIDE = 1.55;
const DUST_LIFE = .48;
const TAU = 2 * Math.PI;
const QUARTER = Math.PI / 2;
const FACINGS = ['right', 'down', 'left', 'up'];
const DESKS = [2, 7, 11, 16].map(x => [x, 4]);
const SUPERVISION_SPOTS = DESKS.map(([x]) => {
  const side = x >= 16 ? -1 : 1;
  const extra = x === 7 ? -3 : 3 * side;
  return [side, -side, extra].map(offset => ({
    spot: [x + offset, 5], direction: 'up', pose: 'stand', coachDesk: x
  }));
});
const LOUNGE = [[2, 9], [5, 9], [7, 8], [3, 7]];
const OUTINGS = [
  { spot: [4, 8], direction: 'up', pose: 'stand', activity: 'book' },
  { spot: [4, 9], direction: 'down', pose: 'sit', activity: 'sofa' },
  { spot: [7, 10], direction: 'right', pose: 'stand', activity: 'plant' },
  { spot: [8, 8], direction: 'up', pose: 'stand', activity: 'coffee' }
];
const MEETING = [
  { spot: [12, 8], direction: 'right' },
  { spot: [16, 8], direction: 'left' },
  { spot: [14, 7], direction: 'down' },
  { spot: [14, 10], direction: 'up' }
];
const TYPING = [
  [0, 0], [.12, 1], [.25, 2], [.38, 0], [.57, 1], [.68, 0],
  [.89, 2], [1.04, 1], [1.20, 0], [1.48, 3], [1.74, 3], [2.07, 0], [2.54, 0]
];
const SPEAKING = [[0, 0], [.34, 1], [.72, 2], [1.03, 1], [1.28, 2], [1.61, 3], [1.96, 0]];
const LISTENING = [[0, 0], [.87, 0], [1.29, 3], [1.68, 0]];
const TALK_TURN = 2.55;
const SUNBEAMS = [62, 119, 170];
const PLANTS = [[7, 66], [289, 66], [36, 111], [131, 169], [284, 116]];
const MEETING_LIGHT = { review: '#b6dcff', needs: '#ffcf8b', joint: '#b5f2cc' };
const STILL = { from: 0, to: 0, blend: 0 };
// Room signs follow the vault language; `zh` stays the source layout.
const ROOM_LABELS = {
  zh: [['工作区', 11, 6], ['休息区', 11, 101], ['会议区', 160, 101]],
  en: [['Work', 11, 6], ['Lounge', 11, 101], ['Meeting', 160, 101]]
};
const roomLabels = (lang) => ROOM_LABELS[lang] || ROOM_LABELS.zh;
// Compact UI strings for the canvas overlay (tooltips, micro bubbles, log lines).
const CANVAS_TEXT = {
  zh: {
    parallel: (n, attention) => '并行 ' + n + ' 项' + (attention ? ' · ' + attention + ' 项待处理' : ''),
    session: '会话开始 · ',
    stepEnd: '本步完成 · 输出 ',
    roundStarted: '本轮开始',
    roundDone: '本轮完成',
    output: '输出 ',
    tool: '工具',
    direct: '网页直派完成 · ',
    directTag: '✓ 直派完成'
  },
  en: {
    parallel: (n, attention) => 'Parallel ' + n + (attention ? ' · ' + attention + ' need attention' : ''),
    session: 'Session started · ',
    stepEnd: 'Step done · output ',
    roundStarted: 'Round started',
    roundDone: 'Round complete',
    output: 'output ',
    tool: 'Tool',
    direct: 'Direct web dispatch · ',
    directTag: '✓ Dispatched'
  }
};
const canvasText = (lang) => CANVAS_TEXT[lang] || CANVAS_TEXT.zh;
const COLOR = {
  ink: '#3a3948', outer: '#4d4d60', workFloor: '#c6d5d3', workWall: '#879f9f',
  loungeFloor: '#d0d1ae', loungeWall: '#a5aa7f', meetingFloor: '#cfc3d5', meetingWall: '#a498b1',
  aisle: '#c0ad97', aisleLine: '#b6a28e', woodDark: '#6b4f4a', wood: '#a77962',
  woodLight: '#dbb195', screen: '#2e3d52', pale: '#e8ead8', sofa: '#698e78', plant: '#54835f'
};
const walkable = (x, y) => {
  if (x <= 0 || x >= COLS - 1 || y <= 0 || y >= ROWS - 1) return false;
  if ((y === 2 || y === 3) && DESKS.some(([dx]) => Math.abs(dx - x) <= 1)) return false;
  if ((y === 8 || y === 9) && x >= 13 && x <= 15) return false;
  return !((y === 6 && (x === 2 || x === 3)) || (x === 7 && y === 7) ||
    (x === 1 && (y === 8 || y === 9)) || (x === 5 && y === 10));
};
const key = (x, y) => y * COLS + x;
const foot = ([x, y]) => [(x + .5) * TILE, y * TILE + 13];
const clamp = (x, min, max) => Math.max(min, Math.min(max, x));
const lerp = (a, b, t) => a + (b - a) * t;
const wrap = (x, size) => ((x % size) + size) % size;
const angleDelta = (from, to) => wrap(to - from + Math.PI, TAU) - Math.PI;
const heading = direction => FACINGS.indexOf(direction) * QUARTER;

function ease(x, start, end) {
  const t = clamp((x - start) / (end - start), 0, 1);
  return t * t * (3 - 2 * t);
}

function pulse(x, start, end) {
  if (x <= start || x >= end) return 0;
  return Math.sin(Math.PI * (x - start) / (end - start)) ** 2;
}

function cue(time, keys) {
  for (let i = 1; i < keys.length; i++) {
    const [end, to] = keys[i];
    if (time <= end) {
      const [start, from] = keys[i - 1];
      return { from, to, blend: ease(time, start, end) };
    }
  }
  return STILL;
}

function cycle(position, count) {
  const phase = wrap(position, count);
  const from = Math.floor(phase);
  return { from, to: (from + 1) % count, blend: phase - from };
}

function findPath(from, to) {
  const start = key(...from);
  const goal = key(...to);
  const visited = new Map([[start, null]]);
  const queue = [from];
  for (let i = 0; i < queue.length; i++) {
    const [x, y] = queue[i];
    const here = key(x, y);
    if (here === goal) {
      const path = [];
      for (let at = goal; at !== start; at = visited.get(at)) path.unshift([at % COLS, Math.floor(at / COLS)]);
      return path;
    }
    for (const [nx, ny] of [[x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]]) {
      const next = key(nx, ny);
      if (!visited.has(next) && walkable(nx, ny)) {
        visited.set(next, here);
        queue.push([nx, ny]);
      }
    }
  }
  return [];
}

function roundCorners(origin, path) {
  const points = [];
  for (let i = 0; i < path.length; i++) {
    const [x, y] = path[i];
    const [px, py] = i ? path[i - 1] : origin;
    const next = path[i + 1];
    if (!next) {
      points.push([x, y]);
      continue;
    }
    const [nx, ny] = next;
    const incoming = Math.hypot(x - px, y - py);
    const outgoing = Math.hypot(nx - x, ny - y);
    const cross = (x - px) * (ny - y) - (y - py) * (nx - x);
    if (Math.abs(cross) < .001 || incoming < .05) {
      points.push([x, y]);
      continue;
    }
    // The bend stays inside the walkable tile of the corner.
    const r = Math.min(.27, incoming / 2, outgoing / 2);
    const ax = x + (px - x) * r / incoming;
    const ay = y + (py - y) * r / incoming;
    const bx = x + (nx - x) * r / outgoing;
    const by = y + (ny - y) * r / outgoing;
    for (const t of [0, .25, .5, .75, 1]) {
      points.push([lerp(lerp(ax, x, t), lerp(x, bx, t), t), lerp(lerp(ay, y, t), lerp(y, by, t), t)]);
    }
  }
  return points;
}

function box(ctx, x, y, w, h, color) {
  ctx.fillStyle = color;
  ctx.fillRect(x, y, w, h);
}

function pixelBox(ctx, x, y, w, h, fill, edge = COLOR.ink) {
  box(ctx, x + 1, y, w - 2, h, edge);
  box(ctx, x, y + 1, w, h - 2, edge);
  box(ctx, x + 1, y + 1, w - 2, h - 2, fill);
}

function flooring(ctx, x, y, w, h, color, seam) {
  box(ctx, x, y, w, h, color);
  for (let row = 0; row < h; row += 8) {
    box(ctx, x, y + row, w, 1, seam);
    for (let col = (row % 16 ? 10 : 0); col < w; col += 20) {
      box(ctx, x + col, y + row + 1, 1, Math.min(7, h - row - 1), seam);
    }
  }
}

function shelf(ctx, x, y, w) {
  pixelBox(ctx, x, y, w, 17, COLOR.woodDark);
  box(ctx, x + 2, y + 3, w - 4, 11, '#714f4b');
  const books = ['#81878f', '#c67e6c', '#e1bf86', '#779c8b', '#9091b1'];
  for (let i = 0; i < Math.floor((w - 4) / 3); i++) {
    const h = i % 3 === 2 ? 7 : 10;
    box(ctx, x + 2 + i * 3, y + 14 - h, 2, h, books[i % books.length]);
    box(ctx, x + 2 + i * 3, y + 12, 2, 1, '#ebccab');
  }
  box(ctx, x + 1, y + 14, w - 2, 2, COLOR.woodLight);
}

function plant(ctx, x, y, sway) {
  box(ctx, x + 1, y + 9, 8, 3, '#61534e44');
  box(ctx, x + 2, y + 8, 6, 4, '#b27666');
  box(ctx, x + 1, y + 7, 8, 2, '#e4a98d');
  box(ctx, x + 4, y + 3, 2, 5, '#44654f');
  box(ctx, x + 1 + sway, y + 1, 4, 3, COLOR.plant);
  box(ctx, x + 5 + sway, y + 2 - .4 * sway, 4, 2, '#75a672');
  box(ctx, x + 3 + sway, y, 3, 3, '#96b982');
  box(ctx, x + .6 * sway, y + 3 + .4 * sway, 3, 2, '#638c68');
}

function windowFrame(ctx, x) {
  pixelBox(ctx, x, 6, 40, 18, '#688f9e');
  box(ctx, x + 2, 8, 36, 5, '#a8cbcf');
  box(ctx, x + 2, 13, 36, 7, '#c8ded5');
  box(ctx, x + 6, 11, 10, 1, '#e0ece0');
  box(ctx, x + 24, 10, 9, 1, '#e0ece0');
  box(ctx, x + 3, 19, 34, 2, '#8cb5a5');
  box(ctx, x + 19, 7, 2, 15, '#657f8b');
  box(ctx, x, 22, 40, 2, '#e2dac3');
}

function desk(ctx, x) {
  box(ctx, x - 29, 60, 58, 3, '#566f6d44');
  pixelBox(ctx, x - 29, 43, 58, 15, COLOR.wood);
  box(ctx, x - 27, 45, 54, 9, COLOR.woodLight);
  box(ctx, x - 28, 55, 56, 2, '#986c59');
  box(ctx, x - 26, 58, 4, 6, COLOR.woodDark);
  box(ctx, x + 22, 58, 4, 6, COLOR.woodDark);
  box(ctx, x - 29, 48, 6, 2, '#d9be81');
  box(ctx, x - 27, 42, 2, 7, '#65584e');
  box(ctx, x - 28, 41, 6, 2, '#f9d68f');
  box(ctx, x - 11, 51, 22, 3, '#667778');
  box(ctx, x + 18, 51, 4, 3, '#e2ddc6');
  box(ctx, x + 24, 48, 3, 4, '#8c6971');
  for (const dx of [-20, 3]) {
    box(ctx, x + dx + 7, 44, 5, 5, '#747277');
    pixelBox(ctx, x + dx, 32, 17, 14, COLOR.screen);
    box(ctx, x + dx + 2, 34, 13, 9, '#526872');
  }
  pixelBox(ctx, x - 7, 67, 14, 9, '#798b93');
  box(ctx, x - 5, 75, 10, 2, '#505a69');
}

function deskActivity(ctx, x, time, actor, keys, animated) {
  const parallel = (actor.workload?.parallel ?? 0) >= 2;
  const active = parallel || actor.mode === 'work' || actor.mode === 'coach';
  ctx.save();
  for (const [i, dx] of [-20, 3].entries()) {
    const left = x + dx + 2;
    box(ctx, left, 34, 13, 9, active ? '#283d50' : '#5c747c');
    if (!active) {
      box(ctx, left + 5, 38, 3, 1, '#b6c5b7');
      continue;
    }
    const scroll = time * (parallel ? (i ? 5.5 : 4.3) : (i ? 2.5 : 3.4)) + i * 7;
    const offset = scroll % 3;
    const first = Math.floor(scroll / 3);
    for (let row = 0; row < 4; row++) {
      const y = parallel && i ? 42 - row * 3 + offset : 34 + row * 3 - offset;
      const line = first + row + i * 5;
      ctx.globalAlpha = .74 * ease(y, 33, 35) * (1 - ease(y, 40.5, 42));
      if (ctx.globalAlpha > 0) {
        const length = 4 + (line * 7 % 6);
        box(ctx, left + 1 + line % 2, Math.max(34, y), length, 1,
          parallel && i ? '#c7afe7' : line % 3 ? '#8dbda6' : '#8fc9d6');
        if (parallel && length < 8) box(ctx, left + 10, Math.max(34, y), 2, 1, '#e1dfb5');
      }
    }
    ctx.globalAlpha = 1;
    if (animated && (i === 0 || parallel)) {
      const blink = pulse((time + i * .68) % 1.6, 0, 1.1);
      ctx.globalAlpha = .8 * blink;
      box(ctx, left + 9, 40, 2, 1, i ? '#ecd8ff' : '#d0f6eb');
      ctx.globalAlpha = .25 * blink;
      box(ctx, x - 10 + i * 13, 45, 9, 1, i ? '#d8b8ef' : '#bceadc');
      ctx.globalAlpha = 1;
    }
  }
  if (active) {
    const idle = .18 + .08 * Math.sin(time * 2.7);
    for (const hand of [1, 2]) {
      const tap = lerp(Number(keys.from === hand), Number(keys.to === hand), keys.blend);
      ctx.globalAlpha = idle + .44 * tap;
      box(ctx, x - 10 + (hand - 1) * 10, 51, 9, 1, '#caead2');
      if (animated && tap > .15) {
        const sparkX = x - 5 + (hand - 1) * 10;
        ctx.globalAlpha = .75 * tap;
        box(ctx, sparkX, 49 - 2 * tap, 1, 1, '#e5f8d9');
        box(ctx, sparkX + (hand === 1 ? -2 : 2), 49, .8, .8, '#b9efe8');
      }
    }
    // Coaching desktops glow amber in both languages; label text is localized.
    const led = actor.mode === 'coaching' || actor.label === '指导中' || actor.label === 'Coaching'
      ? '#f5cf8a' : '#a8e4ba';
    ctx.globalAlpha = .25 + .11 * Math.sin(time * 3.3);
    box(ctx, x + 23, 49, 3, 3, led);
    ctx.globalAlpha = .64 + .12 * Math.sin(time * 3.3);
    box(ctx, x + 24, 50, 1, 1, led);
  }
  if (parallel) {
    ctx.globalAlpha = 1;
    pixelBox(ctx, x + 16, 48, 8, 6, '#b0b5d3', '#70617c');
    pixelBox(ctx, x + 13, 47, 8, 6, '#d4d1b6', '#83745e');
    box(ctx, x + 14, 48, 6, 1, '#f7e8ab');
    ctx.globalAlpha = animated ? .85 * pulse(time % 4.1, 2.8, 3.6) : .5;
    box(ctx, x + 16, 48, 5, 1, '#fff3b6');
    box(ctx, x - 8, 48, 2, 1, '#f9ffd5');
    box(ctx, x + 6, 47, 2, 1, '#f9ffd5');
  }
  ctx.restore();
}

function furniture(ctx) {
  box(ctx, 0, 0, WIDTH, HEIGHT, COLOR.outer);
  flooring(ctx, 4, 24, 296, 55, COLOR.workFloor, '#bbccca');
  flooring(ctx, 4, 79, 296, 20, COLOR.aisle, COLOR.aisleLine);
  flooring(ctx, 4, 111, 143, 77, COLOR.loungeFloor, '#c4c6a3');
  flooring(ctx, 151, 111, 149, 77, COLOR.meetingFloor, '#c5b8cc');
  box(ctx, 4, 3, 296, 21, COLOR.workWall);
  box(ctx, 4, 99, 143, 12, COLOR.loungeWall);
  box(ctx, 151, 99, 149, 12, COLOR.meetingWall);
  box(ctx, 4, 24, 296, 2, '#708c8c');
  box(ctx, 4, 111, 143, 2, '#9ea17a');
  box(ctx, 151, 111, 149, 2, '#a193ab');
  box(ctx, 144, 117, 7, 71, '#c1b29e');
  box(ctx, 147, 119, 1, 68, '#ad9d8d');
  for (const x of [61, 111, 161]) windowFrame(ctx, x);
  for (const x of SUNBEAMS) {
    ctx.fillStyle = '#f3e7b13d';
    ctx.beginPath();
    ctx.moveTo(x, 25); ctx.lineTo(x + 21, 25); ctx.lineTo(x + 48, 75); ctx.lineTo(x + 18, 75);
    ctx.fill();
  }
  shelf(ctx, 227, 5, 29);
  pixelBox(ctx, 266, 6, 27, 14, '#354d55');

  pixelBox(ctx, 14, 134, 110, 39, '#a7aa82', '#a1a47d');
  box(ctx, 17, 137, 104, 33, '#bdbe99');
  for (let i = 0; i < 4; i++) box(ctx, 20, 142 + 7 * i, 97, 1, '#afb08d');
  shelf(ctx, 48, 110, 29);
  shelf(ctx, 76, 110, 24);
  pixelBox(ctx, 23, 145, 76, 21, COLOR.sofa, '#4a665a');
  box(ctx, 25, 147, 72, 5, '#94ab89');
  for (const x of [30, 53, 76]) {
    pixelBox(ctx, x, 153, 20, 8, '#8ba786', '#668370');
    box(ctx, x + 2, 153, 16, 1, '#a8b999');
  }
  box(ctx, 25, 165, 72, 3, '#566d5a');
  pixelBox(ctx, 103, 112, 26, 18, '#ddbb9d');
  pixelBox(ctx, 110, 112, 12, 13, '#586163');
  box(ctx, 112, 114, 8, 2, '#a0b4ae');
  box(ctx, 113, 119, 6, 3, '#d6eadd');
  box(ctx, 114, 121, 4, 2, '#e6d9c1');

  pixelBox(ctx, 168, 119, 118, 63, '#aa9db5', '#a397ab');
  box(ctx, 172, 123, 110, 54, '#bcb0c7');
  box(ctx, 177, 127, 100, 46, '#c5b8ce');
  pixelBox(ctx, 239, 103, 40, 12, '#e5d9c4');
  box(ctx, 243, 106, 10, 1, '#8097b4');
  box(ctx, 258, 107, 16, 1, '#b28d91');
  box(ctx, 248, 110, 17, 1, '#8d8b9e');
  for (const { spot } of MEETING) {
    const [x, y] = foot(spot);
    pixelBox(ctx, x - 7, y - 8, 14, 10, '#8d839a', '#73687f');
    box(ctx, x - 5, y, 10, 2, '#635b71');
  }
}

function atmosphere(ctx, time, animated) {
  ctx.save();
  if (animated) {
    for (const [beam, x] of SUNBEAMS.entries()) {
      for (let i = 0; i < 13; i++) {
        const phase = (time * (.052 + i % 4 * .011) + i * .618 + beam * .137) % 1;
        const y = 25 + phase * 48;
        const width = 21 + 9 * phase;
        const drift = .12 + (i * 7 % 13) * .057 + .062 * Math.sin(time * .8 + i);
        const px = x + phase * 18 + width * drift;
        ctx.globalAlpha = (.37 + .27 * Math.sin(time * 1.5 + i) ** 2) * pulse(phase, 0, 1);
        box(ctx, px, y, i % 4 ? 1.1 : 1.65, 1.2, '#fff6cb');
      }
    }
  }
  ctx.globalAlpha = 1;
  for (const [i, [x, y]] of PLANTS.entries()) {
    plant(ctx, x, y, animated ? .85 * Math.sin(time * 1.18 + i * 1.9) : 0);
  }
  // Wall display and clock share the small board beside the windows.
  const progress = animated ? 4 + 8 * ease(time % 8, 0, 7.5) : 8;
  box(ctx, 269, 14, 13, 2, '#243941');
  box(ctx, 269, 14, progress, 2, '#83cdb3');
  box(ctx, 269, 10, 7, 1, '#8ab8c4');
  box(ctx, 278, 10, 1.2, 1.2, '#f3d593');
  ctx.globalAlpha = animated ? .3 + .7 * pulse(time % 2.3, 0, 1.75) : .65;
  box(ctx, 280.5, 9.7, 1.5, 1.5, '#ddf5c4');
  ctx.globalAlpha = 1;
  pixelBox(ctx, 284, 9, 6, 8, '#dae5cb', '#72999a');
  ctx.strokeStyle = '#4e6d74';
  ctx.lineWidth = .65;
  ctx.beginPath();
  ctx.moveTo(287, 11); ctx.lineTo(287, 13);
  const hand = Math.floor(time) * .33;
  ctx.lineTo(287 + 1.6 * Math.cos(hand), 13 + 1.6 * Math.sin(hand));
  ctx.stroke();
  box(ctx, 113, 115, 2, 1, '#476d61');
  ctx.globalAlpha = animated ? .35 + .65 * pulse(time % 3.4, 0, 2.6) : .65;
  box(ctx, 113, 115, 2, 1, '#bbf1ae');
  ctx.restore();
  if (animated) steam(ctx, 116.5, 119, time + .75, .68, 12);
}

function meetingTable(ctx, time, kind, speaker) {
  const x = 207, y = 130;
  box(ctx, x + 3, y + 18, 47, 5, '#675b7252');
  box(ctx, x + 5, y + 16, 4, 9, COLOR.woodDark);
  box(ctx, x + 43, y + 16, 4, 9, COLOR.woodDark);
  pixelBox(ctx, x, y, 51, 21, COLOR.wood);
  box(ctx, x + 2, y + 2, 47, 15, '#c89e86');
  box(ctx, x + 3, y + 5, 43, 1, '#c0957d');
  box(ctx, x + 4, y + 12, 44, 1, '#c0957d');
  box(ctx, x + 10, y + 5, 10, 6, '#e8e3ce');
  box(ctx, x + 12, y + 7, 6, 1, '#94a2ad');
  box(ctx, x + 27, y + 9, 9, 2, '#876e84');
  box(ctx, x + 38, y + 5, 5, 4, '#f1e7ce');
  if (!kind) return;

  const color = MEETING_LIGHT[kind];
  const beat = (time + .34) % TALK_TURN;
  const focus = .55 + .45 * pulse(beat, .06, 2.4);
  ctx.save();
  ctx.globalAlpha = .31 * focus;
  box(ctx, x + 8, y + 3, 15, 10, color);
  box(ctx, x + 6, y + 5, 19, 6, color);
  ctx.globalAlpha = .9 * focus;
  const page = 1 + 4 * pulse(beat, 1.52, 2.25);
  box(ctx, x + 20 - page, y + 6, page, 4, '#fff3d9');
  box(ctx, x + 11 + Math.floor(beat * 3), y + 8, 1.3, 1.3, color);

  if (kind === 'review') {
    const direction = speaker?.dest.direction === 'left' ? -1 : 1;
    const tip = x + 35 + direction * 6;
    box(ctx, x + 29, y + 12, 13, 1, color);
    box(ctx, tip - direction, y + 11, 1.2, 3, color);
    box(ctx, tip, y + 12, 1.6, 1, '#f9f4da');
  } else if (kind === 'needs') {
    box(ctx, x + 34, y + 5, 2, 4, color);
    box(ctx, x + 34, y + 10, 2, 2, color);
    ctx.globalAlpha = .46 * pulse(beat, .25, 1.55);
    box(ctx, x + 31, y + 6, 1, 4, color);
    box(ctx, x + 38, y + 6, 1, 4, color);
  } else {
    box(ctx, x + 28, y + 11, 14, 1, color);
    for (let i = 0; i < 3; i++) {
      ctx.globalAlpha = .38 + .62 * pulse((beat + i * .47) % TALK_TURN, 0, 1.4);
      box(ctx, x + 27 + i * 7, y + 10, 3, 3, color);
    }
  }
  ctx.restore();
}

function el(doc, tag, cls, text) {
  const element = doc.createElement(tag);
  element.className = cls;
  if (text !== undefined) element.textContent = text;
  return element;
}

function shortElapsed(ms) {
  const total = Math.max(0, Math.floor(Number(ms) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (hours) return hours + 'h';
  if (minutes) return minutes + 'm';
  return total + 's';
}

function parallelLabel(actor, lang = 'zh') {
  const { parallel = 0, attention = 0 } = actor.workload || {};
  return parallel >= 2 ? canvasText(lang).parallel(parallel, attention) : '';
}

function updateParallelBadge(badge, actor) {
  const { parallel = 0, attention = 0 } = actor.workload || {};
  badge.hidden = parallel < 2;
  badge.textContent = parallel >= 2 ? '×' + parallel : '';
  badge.dataset.attention = String(attention > 0);
  badge.setAttribute('aria-hidden', 'true');
}

function loadAtlas(win, bytes) {
  const image = new win.Image();
  const url = win.URL.createObjectURL(new win.Blob([bytes], { type: 'image/png' }));
  image.src = url;
  const ready = image.decode().finally(() => win.URL.revokeObjectURL(url));
  return { image, ready };
}

function portrait(doc, atlas, actor) {
  const icon = el(doc, 'canvas', 'ad-portrait');
  // CSS 最大展示尺寸是详情面板的 48px；按 DPR 提高后备缓冲，再高质量缩放到 30/32/48px。
  const dpr = Math.min(3, doc.defaultView?.devicePixelRatio || 1);
  const size = Math.round(48 * dpr);
  icon.width = icon.height = size;
  const paint = () => {
    const cut = atlasLayout.variants[actor.skin || actor.agent]?.avatar;
    if (!cut || !atlas?.image.naturalWidth) return;
    const ctx = icon.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(atlas.image, ...cut, 0, 0, size, size);
  };
  if (atlas?.image.naturalWidth) paint();
  else atlas?.ready.then(paint, () => {});
  return icon;
}

// Adapted from render.js's stdout/JSON dispatch. Render into text nodes only.
function logLine(line, lang = 'zh') {
  const text = canvasText(lang);
  const payload = line.startsWith('[stdout] ') ? line.slice(9) : line;
  let data;
  try {
    data = JSON.parse(payload);
  } catch {
    return line;
  }
  if (data.type === 'session' && data.sessionId) return text.session + data.sessionId;
  if (data.type === 'status' && data.phase === 'step_end' && data.usage)
    return text.stepEnd + (data.usage.outputTokens ?? '—') + ' tokens';
  if (data.type === 'final' || data.type === 'text' || data.type === 'thinking')
    return data.text || '';
  if (data.type === 'thread.started') return text.session + (data.thread_id || '');
  if (data.type === 'turn.started') return text.roundStarted;
  if (data.type === 'turn.completed')
    return text.roundDone + (data.usage ? ' · ' + text.output + (data.usage.output_tokens ?? '—') + ' tokens' : '');
  if (data.type === 'item.completed' && data.item) {
    const item = data.item;
    if (item.type === 'agent_message' || item.type === 'reasoning') return item.text || '';
    if (item.type === 'command_execution')
      return [item.command, item.aggregated_output].filter(Boolean).join('\n');
    if (item.type === 'mcp_tool_call') return text.tool + ' · ' + item.server + ' / ' + item.tool;
  }
  if (data.type === 'assistant')
    return (
      (data.message?.content || [])
        .map((b) => b.text || (b.name && text.tool + ' · ' + b.name))
        .filter(Boolean)
        .join('\n') || payload
    );
  if (data.type === 'result') return data.result || payload;
  return typeof data.response === 'string' ? data.response : payload;
}

function actorMotion(p, people, time, animated) {
  const activity = p.actor.zone === 'lounge' && !p.path.length ? p.dest.activity : null;
  const weak = p.actor.skin === 'gpt_nerfed';
  const action = {
    group: p.pose === 'talk' ? 'talk' : 'sit', frames: STILL,
    breath: 0, lean: 0, glance: 0, nap: 0, sip: 0, lift: 0, swing: 0, page: 0, daze: 0,
    activity
  };
  if (!animated) return action;

  const t = time + p.index * 1.37;
  action.breath = Math.sin(t * 1.65);
  if (p.dest.coachDesk !== undefined && !p.path.length) {
    const beat = (time - p.restSince) % PATROL_WAIT;
    const side = Math.sign(p.dest.coachDesk - p.x);
    action.glance = side * QUARTER * (.53 * pulse(beat, .4, 2.3) + .3 * pulse(beat, 2.9, 4.7));
    action.lift = -.8 * pulse(beat, 1.85, 2.65);
    action.checkNote = pulse(beat, 2.8, 4.5);
  } else if (p.pose === 'typing') {
    const parallel = (p.actor.workload?.parallel ?? 0) >= 2;
    const tempo = (parallel ? 1.24 : 1) + .07 * p.index;
    action.frames = cue((t * tempo) % TYPING.at(-1)[0], TYPING);
    if (!p.path.length && p.actor.workload?.coaching) {
      const guided = p.actor.activeTasks.filter(task => task.role === 'coach');
      const target = guided[Math.floor(t / 9.4) % guided.length];
      action.coachTarget = people.find(other => other !== p && other.actor.zone === 'work' &&
        target?.runs.some(run => run.agent === other.actor.agent));
      const side = Math.sign((action.coachTarget?.index ?? (p.index < 2 ? 3 : 0)) - p.index);
      const check = pulse(t % 9.4, 4.4, 6.5);
      action.glance = side * QUARTER * .83 * check;
      action.lean = .022 * side * check;
      action.message = (t % 9.4 - 4.35) / 2.45;
    } else if (parallel && !p.path.length) {
      const side = Math.floor(t / 7.6) % 2 ? 1 : -1;
      const switchTask = pulse(t % 7.6, 4.4, 5.6);
      action.glance = side * QUARTER * .62 * switchTask;
      action.lean = side * .023 * switchTask;
    }
  } else if (p.pose === 'talk' && p.actor.zone === 'meeting' && !p.path.length) {
    const group = people.filter(other => other.actor.zone === 'meeting' &&
      other.actor.meeting?.id === p.actor.meeting?.id).sort((a, b) => a.index - b.index);
    const turn = (time + .34) % (group.length * TALK_TURN);
    const slot = Math.floor(turn / TALK_TURN);
    const beat = turn % TALK_TURN;
    const speaking = group[slot] === p;
    const kind = p.actor.meeting?.kind;
    action.speaking = speaking;
    action.frames = cue(weak ? Math.max(0, beat - .27) * .92 : beat, speaking ? SPEAKING : LISTENING);
    const partner = group[(slot + Number(speaking)) % group.length];
    if (partner !== p) {
      const [x, y] = p.assigned.spot;
      const [px, py] = partner.assigned.spot;
      const delta = angleDelta(heading(p.dest.direction), Math.atan2(py - y, px - x));
      action.glance = clamp(delta, -.76 * QUARTER, .76 * QUARTER) * pulse(beat, .03, 1.97);
    }
    const notes = pulse(beat, 1.68, TALK_TURN);
    const side = p.dest.direction === 'left' || p.dest.direction === 'up' ? -1 : 1;
    const emphasis = pulse(beat, .18, 1.62);
    const nod = pulse(beat, kind === 'needs' ? 1.4 : 1.05, 1.78);
    action.glance += side * QUARTER * .48 * notes;
    action.lean = side * (.023 * notes + (speaking ? .035 * emphasis : -.028 * nod) + (weak ? .012 : 0));
    action.lift = speaking ? .8 * emphasis : -.85 * nod;
    if (kind === 'joint' && !speaking && nod > .75) action.nod = nod;
  } else if (activity) {
    const elapsed = time - p.restSince;
    if (weak) action.daze = pulse(t % 6.5, 3.6, 6.4);
    if (activity === 'sofa') {
      const quiet = elapsed % (13.7 + .8 * p.index);
      action.nap = quiet - (weak ? 1.95 : 3.05);
      const stretch = pulse(quiet, .55, 2.3);
      action.lean = .043 * pulse(quiet, 2.2, 6.6) + .02 * stretch + (weak ? .037 : 0);
      action.lift = 1.4 * stretch;
      action.swing = .9 * Math.sin(quiet * 5) * pulse(quiet, .15, 2.9);
    } else if (activity === 'book') {
      action.page = pulse(elapsed % 2.65, .8, 1.55);
      action.lean = .028 + .045 * action.page;
      action.glance = -.3 * pulse(elapsed % 2.65, .35, 1.7);
    } else {
      const glance = elapsed % (9.8 + p.index * .45);
      action.sip = activity === 'coffee' ? pulse(glance, .85, 3.1) : 0;
      const look = pulse(glance, 1.55, 4.7);
      const toward = activity === 'coffee' || activity === 'plant' ? 'right' : 'up';
      action.glance = clamp(angleDelta(heading(p.dest.direction), heading(toward)), -QUARTER, QUARTER) * .86 * look;
      action.lean = (activity === 'plant' ? .04 : .018) * pulse(glance, .7, 4.5);
    }
  }
  return action;
}

function guidance(ctx, p, action) {
  const target = action.coachTarget;
  const phase = action.message;
  if (!target || phase <= 0 || phase >= 1) return;
  const start = foot(DESKS[p.index])[0], end = foot(DESKS[target.index])[0];
  ctx.save();
  for (let i = 0; i < 5; i++) {
    const progress = phase * 1.3 - i * .073;
    if (progress <= 0 || progress >= 1) continue;
    const x = lerp(start, end, progress);
    const y = 33 - 8 * Math.sin(progress * Math.PI);
    ctx.globalAlpha = (.94 - i * .12) * pulse(progress, 0, 1);
    box(ctx, x, y, i === 0 ? 2.6 : 1.35, 1.4, '#ffe0a4');
  }
  ctx.globalAlpha = .72 * pulse(phase, .79, 1);
  box(ctx, end - 3, 32, 6, 1.2, '#ffe0a4');
  ctx.restore();
}

function steam(ctx, x, y, time, opacity, height = 7) {
  ctx.save();
  for (let i = 0; i < 5; i++) {
    const rise = (time * .58 + i / 5) % 1;
    ctx.globalAlpha = opacity * pulse(rise, 0, 1);
    const drift = Math.sin(rise * TAU + i) * (1 + rise);
    box(ctx, x + drift, y - 1 - height * rise, .85 + rise * .8, 1.3, '#f1efe2');
  }
  ctx.restore();
}

function loungeDetails(ctx, p, x, y, action, time, animated) {
  if (action.activity === 'coffee') {
    const left = x + 8.7 - action.sip * 1.6;
    const top = y - 14.5 - action.sip * 9.4;
    box(ctx, left + 3.2, top + .7, 1.5, 2, '#a98871');
    pixelBox(ctx, left, top, 3.9, 3.7, '#ead5b8', '#997967');
    box(ctx, left + .8, top, 2.2, .7, '#fff0ce');
    if (animated) steam(ctx, left + 1.6, top, time, .55);
  }
  if (action.activity === 'book') {
    const left = x - 16, top = y - 16 - action.page;
    const cover = ['#7da6ad', '#ce917f', '#9c86b5', '#a0ae76'][p.index];
    pixelBox(ctx, left, top, 12, 6, cover, '#665967');
    box(ctx, left + 1, top + 1, 5, 3, '#fff0d1');
    box(ctx, left + 6, top + 1, 5, 3, '#e6d5b7');
    box(ctx, left + 7 - 2 * action.page, top + 1 - 2 * action.page, 1 + 2 * action.page, 3, '#fff5de');
  }
  ctx.save();
  if (action.daze > 0) {
    ctx.globalAlpha = .72 * action.daze;
    for (let i = 0; i < 7; i++) {
      const angle = i * .9 + time * 1.6;
      const radius = 1 + i * .49;
      box(ctx, x + 11 + radius * Math.cos(angle), y - 38 + radius * .55 * Math.sin(angle),
        1.15, 1.05, '#efd1fb');
    }
  }
  for (let i = 0; i < 3; i++) {
    const rise = (action.nap - i * .56) / 1.54;
    if (rise <= 0 || rise >= 1) continue;
    ctx.globalAlpha = p.rest * .72 * pulse(rise, 0, 1);
    const left = x + 8 + i * 1.4 + rise * 5;
    const top = y - 36 - 9 * rise + i * .8;
    const size = .72 + rise * .37;
    const rows = i % 2 ? [7, 1, 2, 4, 7] : [7, 2, 7];
    for (let row = 0; row < rows.length; row++) {
      for (let col = 0; col < 3; col++) {
        if (rows[row] & (4 >> col)) box(ctx, left + col * size, top + row * size, size, size, '#f5e9ce');
      }
    }
  }
  ctx.restore();
}

function blendFacing(ctx, image, directions, side, layers, weight) {
  if (weight < .002) return;
  const flip = side === 'right';
  const frames = directions[flip ? 'left' : side];
  if (!frames) return;
  ctx.save();
  if (flip) {
    ctx.translate(atlasLayout.size[0], 0);
    ctx.scale(-1, 1);
  }
  const paint = (frame, alpha) => {
    if (alpha < .002) return;
    ctx.globalAlpha = alpha;
    // 图集矩形以高分辨率像素计，目标尺寸仍用逻辑帧尺寸，由合成上下文高质量下采样。
    ctx.drawImage(image, ...frame, 0, 0, frame[2] / ATLAS_SCALE, frame[3] / ATLAS_SCALE);
  };
  for (const [group, phase, amount] of layers) {
    if (amount < .002) continue;
    const strip = group === 'stand' ? undefined : frames[group];
    const from = strip?.[phase.from] ?? frames.stand;
    const to = strip?.[phase.to] ?? frames.stand;
    if (from === to) paint(from, weight * amount);
    else {
      paint(from, weight * amount * (1 - phase.blend));
      paint(to, weight * amount * phase.blend);
    }
  }
  ctx.restore();
}

function personFoot(p) {
  const [x, y] = foot([p.x, p.y]);
  // Keep the standing sprite clear of the worker within the same aisle tile.
  const offset = p.standSide * p.rest;
  return [x + offset * 7, y + Math.abs(offset) * 2];
}

function sprite(ctx, mixer, atlas, p, action, time, animated) {
  const [x, y] = personFoot(p);
  const gait = ease(p.speed, .10, 1.20) * ease(p.remaining, 0, .12);
  const contact = Math.cos(TAU * 2 * p.travel / STRIDE);
  const width = 15 + 1.9 * gait * contact;
  box(ctx, x - width / 2, y - 1, width, 2.5 + .35 * gait * contact, '#42415539');
  box(ctx, x - width * .34, y - .6, width * .68, 1.35, '#42415526');
  const directions = atlasLayout.variants[p.actor.skin || p.actor.agent]?.directions;
  if (!atlas?.image.naturalWidth || !directions) {
    pixelBox(ctx, x - 5, y - 15, 10, 14, '#8094b8');
    return;
  }

  const shifted = p.heading + p.rest * action.glance;
  const facing = wrap(shifted / QUARTER, 4);
  const side = Math.floor(facing);
  const turn = ease(facing - side, .19, .81);
  const settled = p.pose === 'stand' ? 0 : (1 - gait) * p.rest;
  const idle = animated ? cycle(time * (1.4 + p.index * .04) + p.index, 4) : STILL;
  const walk = cycle(6 * p.travel / STRIDE, 6);
  const layers = [
    [animated ? 'idle' : 'stand', idle, 1 - gait - settled],
    ['walk', walk, gait], [action.group, action.frames, settled]
  ];
  const [w, h] = atlasLayout.size;
  mixer.clearRect(0, 0, w, h);
  // Blend premultiplied frames in a separate surface to keep opaque pixels opaque during turns.
  blendFacing(mixer, atlas.image, directions, FACINGS[side], layers, 1 - turn);
  blendFacing(mixer, atlas.image, directions, FACINGS[(side + 1) % 4], layers, turn);
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(p.rest * action.lean);
  const scale = 1 - .09 * Math.abs(p.standSide) * p.rest;
  ctx.scale(scale * (1 - .085 * Math.sin(Math.PI * (facing - side))), scale * (1 + action.breath * .012 * (1 - gait)));
  const [ax, ay] = atlasLayout.anchor;
  if (Math.abs(action.swing) > .05) {
    const cuff = ay - 5;
    const [mw, mh] = [mixer.canvas.width, mixer.canvas.height];
    const split = Math.round(mh * cuff / h);
    ctx.drawImage(mixer.canvas, 0, 0, mw, split, -ax, -ay - action.lift, w, cuff);
    ctx.transform(1, 0, action.swing * .14, 1, 0, -action.lift);
    ctx.drawImage(mixer.canvas, 0, split, mw, mh - split,
      -ax + .7 * action.swing, cuff - ay, w, h - cuff);
  } else {
    ctx.drawImage(mixer.canvas, -ax, -ay - action.lift, w, h);
  }
  ctx.restore();
  if (action.activity) loungeDetails(ctx, p, x, y, action, time, animated);
  if (action.checkNote > .02) {
    const side = Math.sign(p.x - p.dest.coachDesk);
    const noteX = x + side * 13 - 3;
    ctx.save();
    ctx.globalAlpha = .8 * action.checkNote * p.rest;
    pixelBox(ctx, noteX, y - 19, 7, 8, '#fff4cb', '#6f796b');
    box(ctx, noteX + 2, y - 16, 3, 1, '#86ab92');
    box(ctx, noteX + 2, y - 14, 2, 1, '#86ab92');
    ctx.restore();
  }
}

function patrolRoutes(actors) {
  const deskByKey = new Map(actors.map((actor, index) => [actor.key, index]));
  const reserved = SUPERVISION_SPOTS.map(() => 0);
  return actors.map(actor => {
    if (actor.zone !== 'work' || actor.workload?.running) return [];
    return (actor.coachingTargets ?? []).flatMap(key => {
      const index = deskByKey.get(key);
      if (index === undefined || key === actor.key) return [];
      return [SUPERVISION_SPOTS[index][reserved[index]++]];
    });
  });
}

class OfficeCanvas {
  constructor({ root, canvas, snapshot, atlas, onSelect }) {
    this.root = root;
    this.canvas = canvas;
    this.atlas = atlas;
    this.onSelect = onSelect;
    this.lang = snapshot?.lang === 'en' ? 'en' : 'zh';
    this.doc = root.ownerDocument;
    this.win = this.doc.defaultView;
    this.ctx = canvas.getContext('2d');
    this.pixelScale = 0;
    this.floor = this.doc.createElement('canvas');
    this.desks = this.doc.createElement('canvas');
    const mix = this.doc.createElement('canvas');
    this.mixer = mix.getContext('2d');
    this.mixer.imageSmoothingEnabled = true;
    this.mixer.imageSmoothingQuality = 'high';
    this.mixer.globalCompositeOperation = 'lighter';
    this.syncCanvas();
    this.overlay = el(this.doc, 'div', 'ad-overlay');
    root.append(this.overlay);
    this.signs = [];
    for (const [name, x, y] of roomLabels(this.lang)) {
      const sign = el(this.doc, 'span', 'ad-sign', name);
      sign.style.left = (100 * x / WIDTH) + '%';
      sign.style.top = (100 * y / HEIGHT) + '%';
      this.overlay.append(sign);
      this.signs.push(sign);
    }
    this.people = new Map();
    this.dust = [];
    this.time = 0;
    this.raf = 0;
    this.visible = true;
    this.motion = this.win.matchMedia('(prefers-reduced-motion: reduce)');
    this.visibility = () => {
      this.last = 0;
      this.syncCanvas();
      if (this.motion.matches) {
        this.dust = [];
        for (const p of this.people.values()) {
          if (p.patrol.length) p.assigned = p.patrol[0];
          p.dest = p.assigned;
          this.arrive(p, true);
        }
        this.draw();
      }
      this.schedule();
    };
    this.doc.addEventListener('visibilitychange', this.visibility);
    this.motion.addEventListener('change', this.visibility);
    this.observer = new this.win.IntersectionObserver(([entry]) => {
      this.visible = entry.isIntersecting;
      this.visibility();
    });
    this.observer.observe(root);
    this.resize = new this.win.ResizeObserver(() => {
      this.syncCanvas();
      this.draw();
    });
    this.resize.observe(root);
    this.atlas?.ready.then(() => this.draw(), () => {});
    if (snapshot) this.update(snapshot);
    else this.draw();
  }

  syncCanvas() {
    const dpr = this.win.devicePixelRatio || 1;
    const rect = this.root.getBoundingClientRect();
    const width = rect.width || WIDTH;
    const height = rect.height || HEIGHT;
    // 后备缓冲按 CSS 尺寸 × devicePixelRatio 设置，人物图集再高质量下采样到该分辨率。
    const scale = Math.min(MAX_PIXEL_SCALE,
      Math.max(1, Math.max(width * dpr / WIDTH, height * dpr / HEIGHT)));
    const pw = Math.max(1, Math.round(WIDTH * scale));
    const ph = Math.max(1, Math.round(HEIGHT * scale));
    if (this.pixelScale === scale && this.canvas.width === pw && this.canvas.height === ph) return;
    this.pixelScale = scale;
    this.canvas.width = pw;
    this.canvas.height = ph;
    this.ctx.setTransform(scale, 0, 0, scale, 0, 0);
    this.paintScene();
    const [w, h] = atlasLayout.size;
    this.mixer.canvas.width = Math.max(1, Math.round(w * scale));
    this.mixer.canvas.height = Math.max(1, Math.round(h * scale));
    this.mixer.setTransform(scale, 0, 0, scale, 0, 0);
    this.mixer.imageSmoothingEnabled = true;
    this.mixer.imageSmoothingQuality = 'high';
    this.mixer.globalCompositeOperation = 'lighter';
  }

  paintScene() {
    const scale = this.pixelScale;
    const layer = (target, paint) => {
      target.width = Math.max(1, Math.round(WIDTH * scale));
      target.height = Math.max(1, Math.round(HEIGHT * scale));
      const ctx = target.getContext('2d');
      ctx.setTransform(scale, 0, 0, scale, 0, 0);
      ctx.imageSmoothingEnabled = false;
      paint(ctx);
    };
    // 家具场景仍按逻辑坐标绘制，但直接光栅化到当前设备分辨率，放大时不糊。
    layer(this.floor, furniture);
    layer(this.desks, ctx => { for (const spot of DESKS) desk(ctx, foot(spot)[0]); });
  }

  target(actor, index, meetingIndex) {
    if (actor.zone === 'meeting') {
      const { spot, direction } = MEETING[meetingIndex];
      return { spot, direction, pose: 'talk' };
    }
    if (actor.zone === 'work') {
      const active = actor.mode === 'work' || actor.mode === 'coach' || actor.workload?.parallel >= 2;
      return { spot: DESKS[index], direction: 'up', pose: active ? 'typing' : 'sit' };
    }
    return { spot: LOUNGE[index], direction: ['down', 'down', 'up', 'right'][index],
      pose: index < 2 ? 'sit' : 'stand', activity: ['sofa', 'sofa', 'coffee', 'plant'][index] };
  }

  update(snapshot) {
    let meetings = 0;
    if (snapshot?.lang === 'en' || snapshot?.lang === 'zh') this.lang = snapshot.lang;
    const labels = roomLabels(this.lang);
    (this.signs || []).forEach((sign, index) => {
      if (labels[index] && sign.textContent !== labels[index][0]) sign.textContent = labels[index][0];
    });
    const routes = patrolRoutes(snapshot.actors);
    const removed = new Set(this.people.keys());
    snapshot.actors.forEach((actor, index) => {
      removed.delete(actor.key);
      let p = this.people.get(actor.key);
      const patrol = routes[index];
      // Keep the current stop when equivalent snapshots arrive during a dwell or a walk.
      const current = this.motion.matches ? null : patrol.find(stop => stop.coachDesk === p?.assigned.coachDesk);
      const dest = current ?? patrol[0] ?? this.target(actor, index, actor.zone === 'meeting' ? meetings++ : 0);
      if (!p) {
        const button = el(this.doc, 'button', 'ad-person');
        button.type = 'button';
        const bubble = el(this.doc, 'span', 'ad-bubble');
        bubble.setAttribute('aria-hidden', 'true');
        const parallel = el(this.doc, 'span', 'ad-parallel');
        // 微气泡补充行：紧凑脉搏（耗时 + 最近动作），默认收起，悬停/聚焦时展开，不遮挡场景。
        const pulseTag = el(this.doc, 'span', 'ad-pulse-tag');
        pulseTag.setAttribute('aria-hidden', 'true');
        button.append(bubble, parallel, pulseTag);
        button.onclick = () => this.onSelect(actor.key);
        this.overlay.append(button);
        p = { button, bubble, parallel, pulseTag, actor, index, dest, assigned: dest, patrol,
          travel: 0, outing: false, nextOuting: index };
        this.people.set(actor.key, p);
        this.arrive(p, true);
      } else {
        const changedSeat = p.assigned.spot !== dest.spot || p.actor.zone !== actor.zone;
        p.actor = actor;
        p.index = index;
        p.assigned = dest;
        p.patrol = patrol;
        if (changedSeat) {
          p.outing = false;
          this.move(p, dest);
        } else if (!p.outing || p.dest.spot === dest.spot) {
          p.dest = dest;
          if (!p.path.length) p.pose = dest.pose;
        }
      }
      p.button.dataset.zone = actor.zone;
      p.button.toggleAttribute('data-supervising', patrol.length > 0);
      updateParallelBadge(p.parallel, actor);
      const pulse = actor.pulse?.label || '';
      const text = canvasText(this.lang);
      const direct = actor.webDirect ? text.direct + String(actor.webDirect.agentId || '').replace(/^gemini-web[:@_-]?/i, '') : '';
      p.button.title = [actor.name, actor.label, parallelLabel(actor, this.lang), actor.task?.title, pulse, direct]
        .filter(Boolean).join(' · ');
      p.button.setAttribute('aria-label', p.button.title);
      if (p.pulseTag) {
        // 微气泡只放最短的「耗时 · 最近动作」，超宽由 CSS 截断；完整文案在按钮 title。
        const tag = actor.webDirect ? text.directTag
          : Number.isFinite(actor.pulse?.elapsedMs)
            ? ['⏱' + shortElapsed(actor.pulse.elapsedMs), actor.pulse.action].filter(Boolean).join(' · ')
            : '';
        if (tag !== p.pulseText) {
          p.pulseText = tag;
          p.pulseTag.textContent = tag;
          p.pulseTag.hidden = !tag;
        }
      }
    });
    for (const key of removed) {
      this.people.get(key).button.remove();
      this.people.delete(key);
    }
    this.draw();
    this.schedule();
  }

  move(p, dest) {
    p.dest = dest;
    if (this.motion.matches) return this.arrive(p, true);
    const origin = [p.x, p.y];
    const start = [Math.round(p.x), Math.round(p.y)];
    const tiles = findPath(start, dest.spot);
    if (!tiles.length) {
      if (start[0] !== dest.spot[0] || start[1] !== dest.spot[1]) return this.arrive(p, true);
      if (p.x === start[0] && p.y === start[1]) return this.arrive(p);
      tiles.push(start);
    }
    p.path = roundCorners(origin, tiles);
    p.remaining = 0;
    let previous = origin;
    for (const point of p.path) {
      p.remaining += Math.hypot(point[0] - previous[0], point[1] - previous[1]);
      previous = point;
    }
  }

  arrive(p, immediate = false) {
    [p.x, p.y] = p.dest.spot;
    p.pose = p.dest.pose;
    p.standSide = p.dest.coachDesk === undefined ? 0 : Math.sign(p.x - p.dest.coachDesk);
    p.path = [];
    p.speed = p.remaining = 0;
    p.restSince = this.time;
    p.outing = p.outing && p.dest.spot !== p.assigned.spot;
    if (p.patrol.length) p.wait = PATROL_WAIT;
    else p.wait = p.outing ? 4.2 + p.index * .23 : 7.6 + p.index * 1.9;
    if (immediate) {
      p.heading = heading(p.dest.direction);
      p.rest = 1;
    }
  }

  face(p, angle, dt) {
    const change = angleDelta(p.heading, angle);
    p.heading = Math.abs(change) < .002 ? angle : wrap(p.heading + change * (1 - Math.exp(-14 * dt)), TAU);
  }

  leaveFootprint(p, step) {
    if (this.dust.length >= 20) return;
    const [x, y] = foot([p.x, p.y]);
    const side = step % 2 ? 2.5 : -2.5;
    const dx = Math.cos(p.heading), dy = Math.sin(p.heading);
    this.dust.push({ x: x - 3 * dx - side * dy, y: y - 3 * dy + side * dx,
      dx: -dx + side * .2, dy: -dy, age: 0 });
  }

  advance(p, dt) {
    if (p.path.length) {
      const previousSpeed = p.speed;
      const speedChange = ACCEL * dt;
      // Reserve the braking distance after traveling this frame at the average speed.
      const brakingSpeed = Math.sqrt(Math.max(0, (speedChange / 2) ** 2 + 2 * ACCEL * p.remaining
        - speedChange * previousSpeed)) - speedChange / 2;
      const pace = p.actor.skin === 'gpt_nerfed' ? .72 : 1;
      const strideSpeed = p.patrol.length ? AMBLE * 1.15 : p.outing ? AMBLE : SPEED;
      const target = Math.min(strideSpeed * pace, brakingSpeed);
      p.speed = clamp(target, Math.max(0, previousSpeed - speedChange), previousSpeed + speedChange);
      const distance = Math.min(p.remaining, (p.speed + previousSpeed) * dt / 2);
      const fromX = p.x, fromY = p.y;
      let left = distance;
      while (p.path.length && left > 0) {
        const [x, y] = p.path[0];
        const length = Math.hypot(x - p.x, y - p.y);
        if (length <= left + 1e-6) {
          [p.x, p.y] = p.path.shift();
          left -= length;
        } else {
          p.x = lerp(p.x, x, left / length);
          p.y = lerp(p.y, y, left / length);
          left = 0;
        }
      }
      if (distance > 0) this.face(p, Math.atan2(p.y - fromY, p.x - fromX), dt);
      const previousStep = Math.floor(2 * p.travel / STRIDE);
      p.travel += distance;
      p.remaining = Math.max(0, p.remaining - distance);
      const step = Math.floor(2 * p.travel / STRIDE);
      if (step !== previousStep && p.speed > .35) this.leaveFootprint(p, step);
      if (!p.path.length || p.remaining < 1e-6) this.arrive(p);
    } else {
      this.face(p, heading(p.dest.direction), dt);
      if (p.actor.zone === 'lounge') p.wait -= dt;
      if (p.outing && p.wait <= 0) this.move(p, p.assigned);
      if (p.patrol.length > 1) {
        p.wait -= dt;
        if (p.wait <= 0) {
          const next = (p.patrol.indexOf(p.assigned) + 1) % p.patrol.length;
          p.assigned = p.patrol[next];
          this.move(p, p.assigned);
        }
      }
    }
    p.rest = lerp(p.rest, p.path.length ? 0 : 1, 1 - Math.exp(-9 * dt));
  }

  stroll() {
    let ready;
    for (const p of this.people.values()) {
      if (p.outing) return;
      if (p.actor.zone === 'lounge' && !p.path.length && p.wait <= 0 && (!ready || p.wait < ready.wait)) ready = p;
    }
    if (ready) {
      ready.outing = true;
      this.move(ready, OUTINGS[ready.nextOuting]);
      ready.nextOuting = (ready.nextOuting + 1) % OUTINGS.length;
    }
  }

  bubble(p, action, animated) {
    if (p.path.length) return null;
    const t = this.time + p.index * 1.37;
    if (p.actor.meeting) {
      const kind = p.actor.meeting.kind;
      if (animated && action.nod) return ['✓', action.nod];
      return [kind === 'review' ? '⇄' : kind === 'needs' ? '!' : '💬', animated ? pulse(t % 4, 0, 1.55) : 1];
    }
    if (!animated || p.patrol.length) return null;
    if (p.actor.skin === 'gpt_nerfed' && t % 5 < 1.5) return ['?', pulse(t % 5, 0, 1.5)];
    if (p.actor.zone === 'work' && p.pose === 'typing') {
      const hotkey = pulse(t % 6.4, .45, 1.77);
      const idea = pulse(t % 16.5, 10, 11.45);
      return hotkey > idea ? ['⌘', hotkey] : ['💡', idea];
    }
    return null;
  }

  placeOverlay(p, action, animated) {
    const [x, y] = personFoot(p);
    if (p.overlayX !== x || p.overlayY !== y) {
      p.button.style.left = (100 * x / WIDTH) + '%';
      p.button.style.top = (100 * y / HEIGHT) + '%';
      p.button.style.zIndex = String(2 + Math.floor(p.y));
      p.overlayX = x;
      p.overlayY = y;
    }
    const [symbol, alpha] = this.bubble(p, action, animated) ?? ['', 0];
    const opacity = alpha * p.rest;
    const glyph = opacity > .012 ? symbol : '';
    if (glyph !== p.glyph) {
      p.glyph = glyph;
      p.bubble.textContent = glyph;
      p.bubble.hidden = !glyph;
      p.bubble.dataset.cue = glyph;
    }
    if (glyph) p.bubble.style.opacity = opacity.toFixed(3);
  }

  draw() {
    if (this.closed) return;
    const ctx = this.ctx;
    const animated = !this.motion.matches;
    const time = animated ? this.time : 0;
    const list = [...this.people.values()].sort((a, b) => a.y - b.y || a.index - b.index);
    const poses = list.map(p => [p, actorMotion(p, list, time, animated)]);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(this.floor, 0, 0, this.floor.width / this.pixelScale, this.floor.height / this.pixelScale);
    atmosphere(ctx, time, animated);
    ctx.drawImage(this.desks, 0, 0, this.desks.width / this.pixelScale, this.desks.height / this.pixelScale);
    // 角色图集是高分辨率源图，人物绘制开启高质量平滑下采样。
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    for (const [p, action] of poses) {
      if (p.actor.zone === 'work' && !p.path.length && !p.patrol.length) {
        deskActivity(ctx, foot(DESKS[p.index])[0], animated ? time + p.index * .54 : 0, p.actor, action.frames, animated);
        if (animated) guidance(ctx, p, action);
      }
    }
    for (const d of this.dust) {
      const life = d.age / DUST_LIFE;
      ctx.globalAlpha = .44 * pulse(life, 0, 1);
      const x = d.x + d.dx * life * 2;
      const y = d.y + (d.dy - 1.4) * life;
      box(ctx, x, y, 1.45 + life * 1.2, .72 + .48 * life, '#d9bc9d');
      box(ctx, x + 2 + life, y - .65, .66 + .32 * life, .64, '#ecd6b9');
    }
    ctx.globalAlpha = 1;
    // The meeting table occludes the far seats, and the near seats cover its edge.
    for (const [p, action] of poses) {
      if (p.y < 8) sprite(ctx, this.mixer, this.atlas, p, action, time, animated);
    }
    const meeting = poses.find(([p]) => animated && p.pose === 'talk' && !p.path.length && p.actor.meeting);
    const speaker = meeting && poses.find(([p, action]) => action.speaking && p.actor.meeting?.id === meeting[0].actor.meeting.id);
    meetingTable(ctx, time, meeting?.[0].actor.meeting.kind, speaker?.[0]);
    for (const [p, action] of poses) {
      if (p.y >= 8) sprite(ctx, this.mixer, this.atlas, p, action, time, animated);
      this.placeOverlay(p, action, animated);
    }
  }

  schedule() {
    if (this.closed) return;
    if (this.doc.hidden || !this.visible || this.motion.matches) {
      if (this.raf) this.win.cancelAnimationFrame(this.raf);
      this.raf = 0;
      return;
    }
    if (this.raf) return;
    this.raf = this.win.requestAnimationFrame(now => {
      this.raf = 0;
      const dt = this.last ? Math.min(.06, (now - this.last) / 1000) : 0;
      this.last = now;
      this.time += dt;
      for (const d of this.dust) d.age += dt;
      this.dust = this.dust.filter(d => d.age < DUST_LIFE);
      for (const p of this.people.values()) this.advance(p, dt);
      this.stroll();
      this.draw();
      this.schedule();
    });
  }

  close() {
    this.closed = true;
    this.win.cancelAnimationFrame(this.raf);
    this.resize.disconnect();
    this.observer.disconnect();
    this.doc.removeEventListener('visibilitychange', this.visibility);
    this.motion.removeEventListener('change', this.visibility);
    this.overlay.remove();
    this.people.clear();
  }
}

module.exports = { OfficeCanvas, loadAtlas, logLine, portrait, updateParallelBadge, parallelLabel, findPath, DESKS, LOUNGE, MEETING };
