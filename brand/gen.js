// 重新生成卡通版 Rz（可复用）
const fs = require('fs');
const path = require('path');

const R = 'M727-477Q727-414 693-363Q659-312 594-288L747 0L499 0L377-251L295-251L295 0L74 0L74-688L495-688Q569-688 621.50-659.50Q674-631 700.50-582.50Q727-534 727-477M502-468Q502-495 484-513Q466-531 440-531L295-531L295-404L440-404Q466-404 484-422.50Q502-441 502-468';

const TRACK = 770;
const INFLATE = 14;
const OUTLINE = 13;
const ZW = 535;
// 字体自带 z 的右上端有一个 9 单位的台阶（526 vs 535），描边放大后会变成折痕，这里对齐掉
const Z = 'M535-528L302-135L535-135L535 0L20 0L20-65L242-393L32-393L32-528Z';

const INK = '#2A231E', CORAL = '#F2683C', CREAM = '#FFF3DF', MINT = '#C7E9D5', SUN = '#FFC94A';

const LETTERS = [
  { kind: 'glyph', d: R, x: 0, cx: 74 + (747 - 74) / 2, rot: -5 },
  { kind: 'glyph', d: Z, x: TRACK, cx: TRACK + 20 + (535 - 20) / 2, rot: 4 },
];

const W = TRACK + ZW;

function body(fills, { outline = OUTLINE, inflate = INFLATE } = {}) {
  return LETTERS.map((l, i) => {
    const c = Array.isArray(fills) ? fills[i] : fills;
    const tr = `rotate(${l.rot} ${l.x + l.cx} 0) translate(${l.x} 0)`;
    return `<g fill="${INK}" stroke="${INK}" stroke-width="${2 * (inflate + outline)}" stroke-linejoin="round" stroke-linecap="butt"><path d="${l.d}" transform="${tr}"/></g>` +
      `<g fill="${c}" stroke="${c}" stroke-width="${2 * inflate}" stroke-linejoin="round" stroke-linecap="butt"><path d="${l.d}" transform="${tr}"/></g>`;
  }).join('');
}

const layout = (box, cx = 80, cy = 80) => {
  const s = box / W, w = W * s, h = 688 * s;
  return { s, w, h, x: cx - w / 2, y: cy - h / 2, t: `translate(${(cx - w / 2).toFixed(2)} ${(cy + h / 2).toFixed(2)}) scale(${s.toFixed(5)})` };
};

const sparkle = (cx, cy, r, color = SUN) =>
  `<path fill="${color}" d="M${cx} ${cy - r}Q${cx + r * 0.2} ${cy - r * 0.2} ${cx + r} ${cy}Q${cx + r * 0.2} ${cy + r * 0.2} ${cx} ${cy + r}Q${cx - r * 0.2} ${cy + r * 0.2} ${cx - r} ${cy}Q${cx - r * 0.2} ${cy - r * 0.2} ${cx} ${cy - r}Z"/>`;

function mark({ box = 114, fills = CORAL, rot = -3, id, cx = 80, cy = 80 }) {
  const L = layout(box, cx, cy);
  return `<g transform="rotate(${rot} ${cx} ${cy})">
    <g transform="translate(0 5)" opacity="0.12"><g transform="${L.t}">${body(INK)}</g></g>
    <g transform="${L.t}">${body(fills)}</g>
    <g mask="url(#${id})" opacity="0.34"><g transform="rotate(-20 ${cx} ${cy})">
      <rect x="${(L.x + L.w * 0.04).toFixed(2)}" y="${(L.y + L.h * 0.08).toFixed(2)}" width="${(L.w * 0.42).toFixed(2)}" height="${(L.h * 0.15).toFixed(2)}" rx="${(L.h * 0.075).toFixed(2)}" fill="#fff"/>
    </g></g>
  </g>`;
}

const maskFor = (box, id, cx = 80, cy = 80) => {
  const L = layout(box, cx, cy);
  return `<mask id="${id}" maskUnits="userSpaceOnUse" x="0" y="0" width="160" height="160"><g transform="${L.t}">${body('#fff', { outline: OUTLINE })}</g></mask>`;
};

const doc = (inner) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 160" width="512" height="512" role="img" aria-label="Rz"><title>Rz</title>${inner}</svg>\n`;

const tile = (bg, fills) => doc(`<defs>${maskFor(114, 'k')}</defs>
  <rect x="4" y="4" width="152" height="152" rx="42" fill="${bg}"/>
  ${mark({ box: 114, fills, id: 'k' })}
  ${sparkle(134, 40, 6.5)}${sparkle(26, 118, 4.5, '#fff')}`);

const files = {
  'rz-icon.svg': tile(CREAM, CORAL),
  'rz-icon-mint.svg': tile(MINT, CORAL),
  'rz-icon-duo.svg': tile(MINT, [CORAL, SUN]),
  'rz-icon-app.svg': tile(CORAL, CREAM),
  'rz-icon-plain.svg': doc(`<defs>${maskFor(120, 'p')}</defs>${mark({ box: 120, fills: CORAL, id: 'p' })}${sparkle(139, 30, 6)}`),
};

// 字标：按旋转后的四角算 viewBox
function lockup() {
  const rot = (b, deg, cx, cy) => {
    const [x1, y1, x2, y2] = b, a = (deg * Math.PI) / 180;
    return [[x1, y1], [x2, y1], [x2, y2], [x1, y2]].map(([x, y]) => {
      const dx = x - cx, dy = y - cy;
      return [cx + dx * Math.cos(a) - dy * Math.sin(a), cy + dx * Math.sin(a) + dy * Math.cos(a)];
    });
  };
  const p = 27 + 10;
  const rBox = rot([74 - p, -688 - p, 747 + p, p], -5, 410.5, 0);
  const zBox = rot([-p, -572 - p, ZW + p, p], 4, TRACK + ZW / 2, 0).map(([x, y]) => [x + TRACK, y]);
  const all = rBox.concat(zBox);
  const xs = all.map((q) => q[0]), ys = all.map((q) => q[1]);
  const x = Math.min(...xs), y = Math.min(...ys);
  const w = Math.max(...xs) - x, h = Math.max(...ys) - y;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${x.toFixed(1)} ${y.toFixed(1)} ${w.toFixed(1)} ${h.toFixed(1)}" width="${Math.round(w * 0.4)}" height="${Math.round(h * 0.4)}" role="img" aria-label="Rz"><title>Rz</title>
  ${body(CORAL)}
</svg>
`;
}
files['rz-lockup.svg'] = lockup();

for (const [n, c] of Object.entries(files)) fs.writeFileSync(path.join(__dirname, n), c);
console.log('regenerated', Object.keys(files).join(', '));
