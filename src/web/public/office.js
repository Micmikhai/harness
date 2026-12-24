/* ==========================================================================
   OFFICE  (src/web/public/office.js)
   Original, code-drawn isometric pixel office. No tilesets or third-party art.
   The room is painted once to an offscreen canvas; every frame only the living
   things (teammates, monitors, steam, lamps, cat, bubbles) are redrawn.
   ========================================================================== */

import { AVATARS } from "/team.js";

const W = 640;
const H = 400;
const COLS = 17;
const ROWS = 12;
const OX = 280;
const OY = 108;
const WALL_H = 78;

const P = {
  ink: "#2b1a27", cream: "#fff6e2", wallTop: "#fff1d5", wallEdge: "#c08f6a",
  plaster: "#f1d6ab", plaster2: "#e7c594", rail: "#7a4637", railHi: "#a66a4b",
  base: "#4a2a30", brick: "#a75642", brick2: "#b9664d", brick3: "#914637",
  mortar: "#d29a76", floorA: "#9e6449", floorB: "#aa6e50", floorC: "#955c45",
  floorD: "#b47756", floorLine: "#73432f", floorHi: "#cb8d63",
  woodTop: "#c88a59", woodHi: "#e3ad76", woodL: "#7c4b37", woodR: "#613830",
  woodDark: "#4a2a2c", red: "#cb4c3c", redDark: "#9a3536", redHi: "#ea7659",
  gold: "#e2a23a", goldHi: "#f5cf6e", green: "#57814f", greenHi: "#7ba765",
  greenDark: "#38583d", blue: "#4f8198", glass: "#8cc2cf", glassHi: "#d6eee8",
  glassDeep: "#5f9fb0", frame: "#d99b45", frameHi: "#f3cb7a",
  screen: "#263640", screenGlow: "#7fd4c5", white: "#fffaf0", gray: "#8d7a72",
};

const iso = (gx, gy, z = 0) => ({ x: OX + (gx - gy) * 16, y: OY + (gx + gy) * 8 - z });
const hits = [];

// The room is painted in logical 640x400 space, then zoomed slightly so it
// fills the frame instead of floating in a wide margin.
const ZOOM = 1.18;
const ZOOM_TX = W / 2 - 324.5 * ZOOM;
const ZOOM_TY = H / 2 - 190.5 * ZOOM;

/** Each teammate gets one of these desks. */
export const SEATS = [
  { gx: 2.4, gy: 2.0 },
  { gx: 5.8, gy: 2.0 },
  { gx: 8.8, gy: 2.0 },
  { gx: 3.9, gy: 5.2 },
  { gx: 6.8, gy: 5.3 },
  { gx: 9.7, gy: 5.4 },
  { gx: 13.1, gy: 6.3 },
  { gx: 2.6, gy: 8.9 },
];

export function seatPercent(index) {
  const seat = SEATS[index % SEATS.length];
  const p = iso(seat.gx, seat.gy, 44);
  return { left: `${((p.x * ZOOM + ZOOM_TX) / W) * 100}%`, top: `${((p.y * ZOOM + ZOOM_TY) / H) * 100}%` };
}

export function createOffice(canvas, options = {}) {
  const ctx = canvas.getContext("2d");
  canvas.width = W;
  canvas.height = H;
  const bg = document.createElement("canvas");
  bg.width = W;
  bg.height = H;
  const bctx = bg.getContext("2d");
  paintRoom(bctx);

  let agents = [];
  let selectedId = null;
  let hoverId = null;
  let raf = 0;
  let start = performance.now();
  let alive = true;
  let lastAgents = "";

  function drawFrame(now) {
    if (!alive) return;
    const t = (now - start) / 1000;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, W, H);
    ctx.globalAlpha = 1;
    ctx.save();
    ctx.setTransform(ZOOM, 0, 0, ZOOM, ZOOM_TX, ZOOM_TY);
    ctx.drawImage(bg, 0, 0);
    const items = [];
    // Static furniture that a person can sit behind or in front of.
    for (let i = 0; i < SEATS.length; i += 1) {
      const a = agents[i];
      const seat = SEATS[i];
      items.push({ d: seat.gx + seat.gy, kind: "desk", i, a, seat, t });
    }
    items.push({ d: 12.2 + 2.0 + 0.2, kind: "coffee", t });
    items.push({ d: 10.2 + 8.3 - 0.4, kind: "lounge", t });
    items.push({ d: 8.6 + 9.6, kind: "cat", t });
    items.push({ d: 0.8 + 10.6, kind: "plant", gx: 0.8, gy: 10.6, big: true, t });
    items.push({ d: 15.6 + 0.8, kind: "plant", gx: 15.6, gy: 0.8, big: false, t });
    items.push({ d: 13.4 + 10.4, kind: "plant", gx: 13.4, gy: 10.4, big: true, t });
    items.push({ d: 1.0 + 2.0, kind: "water", gx: 1.0, gy: 2.0, t });
    items.push({ d: 15.2 + 3.6, kind: "printer", gx: 15.2, gy: 3.6, t });
    items.push({ d: 7.3 + 10.8, kind: "beanbag", gx: 7.3, gy: 10.8, t });
    items.push({ d: 0.9 + 6.4, kind: "cabinet", gx: 0.9, gy: 6.4, t });
    items.push({ d: 14.6 + 9.0, kind: "boxes", gx: 14.6, gy: 9.0, t });
    items.sort((a, b) => a.d - b.d);
    hits.length = 0;
    for (const item of items) drawItem(ctx, item, t);
    ctx.restore();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    // Foreground warmth: soft vignette and tiny dust motes in window light.
    const g = ctx.createLinearGradient(0, 250, 0, H);
    g.addColorStop(0, "rgba(40,20,30,0)");
    g.addColorStop(1, "rgba(40,20,30,.20)");
    ctx.fillStyle = g;
    ctx.fillRect(0, 250, W, H - 250);
    for (let i = 0; i < 9; i += 1) {
      const x = 330 + ((i * 53 + t * 4 * (1 + (i % 3))) % 230);
      const y = 100 + ((i * 37 + Math.sin(t * 0.6 + i) * 14 + 140) % 180);
      ctx.fillStyle = `rgba(255,232,170,${0.16 + 0.12 * Math.sin(t + i)})`;
      ctx.fillRect(Math.round(x), Math.round(y), 2, 2);
    }
    raf = requestAnimationFrame(drawFrame);
  }
  raf = requestAnimationFrame(drawFrame);

  function drawItem(c, item, t) {
    switch (item.kind) {
      case "desk": drawWorkstation(c, item.i, item.seat, item.a, item.t, item.i === 0); break;
      case "coffee": drawCoffeeBar(c, t); break;
      case "lounge": drawLounge(c, t); break;
      case "cat": drawCat(c, t); break;
      case "plant": drawPlant(c, item.gx, item.gy, item.big, t); break;
      case "water": drawCooler(c, item.gx, item.gy); break;
      case "printer": drawPrinter(c, item.gx, item.gy); break;
      case "beanbag": drawBeanbag(c, item.gx, item.gy); break;
      case "cabinet": drawCabinet(c, item.gx, item.gy); break;
      case "boxes": drawBoxes(c, item.gx, item.gy, t); break;
      default: break;
    }
  }

  function pick(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    const sx = ((clientX - rect.left) / rect.width) * W;
    const sy = ((clientY - rect.top) / rect.height) * H;
    const x = (sx - ZOOM_TX) / ZOOM;
    const y = (sy - ZOOM_TY) / ZOOM;
    for (let i = hits.length - 1; i >= 0; i -= 1) {
      const h = hits[i];
      if (x >= h.x && x <= h.x + h.w && y >= h.y && y <= h.y + h.h) return h.id;
    }
    return null;
  }

  canvas.addEventListener("click", (event) => {
    const id = pick(event.clientX, event.clientY);
    if (id && options.onSelect) options.onSelect(id);
  });
  canvas.addEventListener("mousemove", (event) => {
    const id = pick(event.clientX, event.clientY);
    if (id !== hoverId) {
      hoverId = id;
      canvas.style.cursor = id ? "pointer" : "default";
    }
  });
  canvas.addEventListener("mouseleave", () => { hoverId = null; canvas.style.cursor = "default"; });

  return {
    setAgents(next, selected) {
      agents = next || [];
      selectedId = selected || null;
    },
    pickAt(x, y) { return pick(x, y); },
    agentCount() { return agents.length; },
    destroy() { alive = false; cancelAnimationFrame(raf); },
  };
}

// ------------------------------------------------------------------ static room

function poly(c, pts, fill, stroke, lw = 1) {
  c.beginPath();
  c.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length; i += 1) c.lineTo(pts[i].x, pts[i].y);
  c.closePath();
  if (fill) { c.fillStyle = fill; c.fill(); }
  if (stroke) { c.strokeStyle = stroke; c.lineWidth = lw; c.stroke(); }
}

function rect(c, x, y, w, h, fill) {
  c.fillStyle = fill;
  c.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h));
}

function paintRoom(c) {
  c.imageSmoothingEnabled = false;
  // Transparent page backdrop is drawn by CSS. Room shadow first.
  c.fillStyle = "rgba(60,30,35,.16)";
  c.beginPath();
  c.ellipse(322, 334, 250, 34, 0, 0, Math.PI * 2);
  c.fill();

  // Diorama base thickness.
  const a = iso(0, ROWS), b = iso(COLS, ROWS), d = iso(COLS, 0);
  poly(c, [a, b, { x: b.x, y: b.y + 12 }, { x: a.x, y: a.y + 12 }], "#6b3c37");
  poly(c, [b, d, { x: d.x, y: d.y + 12 }, { x: b.x, y: b.y + 12 }], "#4f2d31");
  for (let i = 0; i < COLS; i += 1) {
    const p1 = iso(i, ROWS), p2 = iso(i + 0.5, ROWS);
    rect(c, p2.x, p2.y + 2, 5, 2, "#7e4a3f");
    const q1 = iso(COLS, i), q2 = iso(COLS, i + 0.5);
    rect(c, q2.x, q2.y + 2, 4, 2, "#5f3836");
  }

  // Floor tiles.
  for (let gy = 0; gy < ROWS; gy += 1) {
    for (let gx = 0; gx < COLS; gx += 1) {
      const tone = (gx + gy * 2) % 4;
      const fill = [P.floorA, P.floorB, P.floorC, P.floorD][tone];
      const p0 = iso(gx, gy), p1 = iso(gx + 1, gy), p2 = iso(gx + 1, gy + 1), p3 = iso(gx, gy + 1);
      poly(c, [p0, p1, p2, p3], fill, P.floorLine, 1);
      // Plank grain: one or two tiny highlights.
      if ((gx * 3 + gy) % 2 === 0) {
        const g1 = iso(gx + 0.25, gy + 0.32), g2 = iso(gx + 0.72, gy + 0.32);
        c.fillStyle = P.floorHi;
        c.globalAlpha = 0.55;
        c.fillRect(Math.round(g1.x), Math.round(g1.y), 2, 1);
        c.fillRect(Math.round((g1.x + g2.x) / 2), Math.round(g1.y + 1), 3, 1);
        c.globalAlpha = 1;
      }
      if ((gx + gy) % 5 === 0) {
        const k = iso(gx + 0.55, gy + 0.62);
        rect(c, k.x, k.y, 2, 2, P.floorLine);
      }
    }
  }

  paintRugs(c);
  // Warm pools of afternoon light falling in from the windows.
  c.save();
  c.globalAlpha = 0.16;
  poly(c, [iso(4.4, 0.8), iso(7.2, 0.8), iso(9.2, 2.9), iso(6.4, 2.9)], "#ffe3a0");
  poly(c, [iso(9.6, 0.8), iso(12.4, 0.8), iso(14.6, 3.0), iso(11.8, 3.0)], "#ffe3a0");
  c.restore();
  paintWalls(c);
  paintWindow(c, 4.2, 0, 3.4, 46);
  paintWindow(c, 9.4, 0, 3.2, 46);
  paintLeftWallDecor(c);
}

function paintRugs(c) {
  // Warm runner rug under the lead area.
  const rug = (x0, y0, x1, y1, fill, edge, stripe) => {
    const a = iso(x0, y0), b = iso(x1, y0), d = iso(x1, y1), e = iso(x0, y1);
    poly(c, [a, b, d, e], edge);
    const i = 0.12;
    poly(c, [iso(x0 + i, y0 + i), iso(x1 - i, y0 + i), iso(x1 - i, y1 - i), iso(x0 + i, y1 - i)], fill);
    for (let k = 0.55; k < x1 - x0 - 0.4; k += 0.8) {
      const p = iso(x0 + k, y0 + 0.55), q = iso(x0 + k + 0.22, y0 + 0.78);
      rect(c, q.x - 1, p.y, 4, 2, stripe);
    }
  };
  rug(2.3, 1.4, 4.3, 3.3, "#b94a3d", "#7c3034", "#efc568");
  rug(5.5, 1.6, 10.7, 3.5, "#c7774f", "#8d4539", "#f3d7a2");
  rug(5.5, 4.4, 10.7, 6.3, "#7c8f78", "#4d6157", "#e8d6b0");
  // Doormat near the front-left edge.
  poly(c, [iso(2.2, 10.3), iso(4.2, 10.3), iso(4.2, 11.2), iso(2.2, 11.2)], "#a34a3d");
  poly(c, [iso(2.4, 10.45), iso(4.0, 10.45), iso(4.0, 11.05), iso(2.4, 11.05)], "#d5a45e");
  for (let k = 0; k < 5; k += 1) {
    const p = iso(2.55 + k * 0.3, 10.7);
    rect(c, p.x, p.y, 3, 2, "#a34a3d");
  }
}

function paintWalls(c) {
  // Left back wall along gx = 0 (runs gy 0..ROWS).
  const l0 = iso(0, 0), l1 = iso(0, ROWS);
  const up = (p) => ({ x: p.x, y: p.y - WALL_H });
  poly(c, [l0, l1, up(l1), up(l0)], "#f3d9ae");
  poly(c, [{
    x: l0.x, y: l0.y - WALL_H,
  }, {
    x: l1.x, y: l1.y - WALL_H,
  }, {
    x: l1.x, y: l1.y - WALL_H + 6,
  }, {
    x: l0.x, y: l0.y - WALL_H + 6,
  }], P.wallTop);
  // Brick wainscot band.
  poly(c, [up(l0), up(l1), {
    x: l1.x, y: l1.y - 22,
  }, {
    x: l0.x, y: l0.y - 22,
  }], P.mortar);
  for (let gy = 0; gy < ROWS; gy += 0.55) {
    const p = iso(0, gy, 22), q = iso(0, gy + 0.5, 22);
    if (q.x < l1.x + 2) {
      const row = Math.round(gy / 0.55) % 2;
      const off = row ? 0.25 : 0;
      const rp = iso(0, gy + off, 22), rq = iso(0, Math.min(ROWS, gy + off + 0.47), 22);
      if (rq.x < l1.x - 1) {
        c.strokeStyle = [P.brick, P.brick2, P.brick3][Math.round(gy * 2.3) % 3];
        c.lineWidth = 4;
        c.beginPath(); c.moveTo(rp.x, rp.y - 2); c.lineTo(rq.x, rq.y - 2); c.stroke();
      }
    }
  }
  // Chair rail and skirting.
  c.strokeStyle = P.railHi; c.lineWidth = 3;
  c.beginPath(); c.moveTo(up(iso(0, 0)).x, up(iso(0, 0)).y + 21); c.lineTo(up(iso(0, ROWS)).x, up(iso(0, ROWS)).y + 21); c.stroke();
  c.strokeStyle = P.base; c.lineWidth = 4;
  c.beginPath(); c.moveTo(l0.x, l0.y); c.lineTo(l1.x, l1.y); c.stroke();

  // Right back wall along gy = 0 (runs gx 0..COLS).
  const r0 = iso(0, 0), r1 = iso(COLS, 0);
  poly(c, [r0, r1, up(r1), up(r0)], "#f7dfb6");
  poly(c, [up(r0), up(r1), { x: r1.x, y: r1.y - WALL_H + 6 }, { x: r0.x, y: r0.y - WALL_H + 6 }], P.wallTop);
  // Cream plaster with a wood wainscot and brick kickboard.
  poly(c, [up(r0), up(r1), { x: r1.x, y: r1.y - 24 }, { x: r0.x, y: r0.y - 24 }], P.plaster2);
  poly(c, [up(r0), up(r1), { x: r1.x, y: r1.y - 18 }, { x: r0.x, y: r0.y - 18 }], P.mortar);
  for (let gx = 0; gx < COLS; gx += 0.55) {
    const row = Math.round(gx / 0.55) % 2;
    const off = row ? 0.26 : 0;
    const p = iso(gx + off, 0, 20), q = iso(Math.min(COLS, gx + off + 0.48), 0, 20);
    if (q.x < r1.x - 1) {
      c.strokeStyle = [P.brick2, P.brick, P.brick3][Math.round(gx * 2.1) % 3];
      c.lineWidth = 4;
      c.beginPath(); c.moveTo(p.x, p.y - 2); c.lineTo(q.x, q.y - 2); c.stroke();
    }
  }
  c.strokeStyle = P.rail; c.lineWidth = 4;
  c.beginPath(); c.moveTo(up(iso(0, 0)).x, up(iso(0, 0)).y + 24); c.lineTo(up(iso(COLS, 0)).x, up(iso(COLS, 0)).y + 24); c.stroke();
  c.strokeStyle = P.railHi; c.lineWidth = 1;
  c.beginPath(); c.moveTo(up(iso(0, 0)).x, up(iso(0, 0)).y + 22); c.lineTo(up(iso(COLS, 0)).x, up(iso(COLS, 0)).y + 22); c.stroke();
  c.strokeStyle = P.base; c.lineWidth = 4;
  c.beginPath(); c.moveTo(r0.x, r0.y); c.lineTo(r1.x, r1.y); c.stroke();
  // Wall cap highlight.
  c.strokeStyle = P.wallEdge; c.lineWidth = 2;
  c.beginPath(); c.moveTo(l1.x, l1.y - WALL_H); c.lineTo(r0.x, r0.y - WALL_H); c.lineTo(r1.x, r1.y - WALL_H); c.stroke();

  // A little string of bunting pinned along the right wall, with a gentle sag.
  const bunt = [P.red, P.gold, "#7fa5a0", P.cream, P.red, "#7fa5a0", P.gold, P.red, P.cream];
  const flags = [];
  for (let i = 0; i < 9; i += 1) {
    const p = iso(1.7 + i * 0.62, 0, WALL_H - 6);
    const sag = Math.sin((i / 8) * Math.PI) * 6;
    flags.push({ x: p.x, y: p.y + sag });
  }
  c.strokeStyle = P.rail; c.lineWidth = 1;
  c.beginPath();
  flags.forEach((flag, index) => (index === 0 ? c.moveTo(flag.x, flag.y) : c.lineTo(flag.x, flag.y)));
  c.stroke();
  for (let i = 0; i < flags.length; i += 1) {
    const { x, y } = flags[i];
    poly(c, [{ x: x - 4, y: y + 1 }, { x: x + 4, y: y + 1 }, { x, y: y + 8 }], bunt[i % bunt.length], "rgba(43,26,39,.4)", 1);
  }
  // The wall clock between windows.
  const clock = iso(8.35, 0, 45);
  circle(c, clock.x, clock.y + 14, 11, P.woodDark);
  circle(c, clock.x, clock.y + 14, 8, P.cream);
  rect(c, clock.x, clock.y + 8, 1, 6, P.ink);
  rect(c, clock.x + 1, clock.y + 13, 4, 1, P.ink);
  rect(c, clock.x - 1, clock.y + 7, 2, 2, P.gold);

  // Framed pixel posters on the left wall. The wall runs down-left as gy
  // grows, so mounted frames lean the same way (slope -0.5) and sit flush.
  wallFrame(c, 0.95, 28, 22, 26, "#d8674c", "#f4d37d");
  wallFrame(c, 2.5, 24, 18, 20, "#5b8b84", "#f6e8cb");
  wallFrame(c, 4.15, 26, 22, 24, "#e0aa4c", "#5b4a64");
  // Noticeboard with sticky notes, drawn in the board's own plane.
  wallFrame(c, 6.05, 39, 27, 32, "#b9855c", "#e8c48c", (cc, w, h) => {
    const notes = [["#f3c84f", 3, 3], ["#e67e6b", 14, 4], ["#9fcab9", 4, 13], ["#f7e7c3", 15, 15], ["#e68b62", 9, 21]];
    for (const [fill, dx, dy] of notes) {
      cc.fillStyle = "rgba(43,26,39,.24)";
      cc.fillRect(dx + 1, dy + 1, 7, 7);
      cc.fillStyle = fill;
      cc.fillRect(dx, dy, 6, 6);
      cc.fillStyle = "rgba(43,26,39,.42)";
      cc.fillRect(dx + 1, dy + 2, 3, 1);
      cc.fillRect(dx + 1, dy + 4, 4, 1);
    }
    cc.fillStyle = P.red;
    cc.fillRect(w - 6, 2, 3, 3);
  });
}

function circle(c, x, y, r, fill) {
  c.fillStyle = fill;
  c.beginPath();
  c.arc(Math.round(x), Math.round(y), r, 0, Math.PI * 2);
  c.fill();
}

function wallFrame(c, gy, z, width, height, border, inside, decorate) {
  const p = iso(0, gy, z);
  // On the left wall the surface recedes down-left as gy grows, so a mounted
  // frame follows that slope (8px up per 16px across) and stays flush.
  const slope = -0.5;
  const x0 = p.x - width / 2, y0 = p.y - height / 2;
  c.save();
  c.translate(Math.round(x0), Math.round(y0));
  c.transform(1, slope, 0, 1, 0, 0);
  // Soft shadow cast onto the plaster, then the frame and its inside.
  c.fillStyle = "rgba(43,26,39,.2)";
  c.fillRect(1, 2, width + 5, height + 5);
  c.fillStyle = border; c.fillRect(-3, -3, width + 6, height + 6);
  c.fillStyle = inside; c.fillRect(0, 0, width, height);
  if (decorate) {
    decorate(c, width, height);
  } else {
    c.fillStyle = "rgba(43,26,39,.55)";
    c.fillRect(4, 5, width - 8, 2);
    c.fillRect(4, 9, width - 13, 2);
    c.fillRect(4, 13, width - 10, 2);
  }
  c.restore();
}

function paintWindow(c, gx, gy, width, height) {
  // Window on the right wall (gy = 0), following the wall slope.
  const p = iso(gx, 0, 24 + height);
  c.save();
  c.translate(Math.round(p.x), Math.round(p.y + 8));
  c.transform(1, 0.5, 0, 1, 0, 0);
  c.fillStyle = P.frame; c.fillRect(-3, -3, width * 16 + 6, height + 6);
  c.fillStyle = P.frameHi; c.fillRect(0, 0, width * 16, height);
  const w = width * 16;
  c.fillStyle = P.glass; c.fillRect(3, 3, w - 6, height - 6);
  c.fillStyle = P.glassHi; c.fillRect(3, 3, w - 6, 10);
  c.fillStyle = P.glassDeep; c.fillRect(3, height - 13, w - 6, 10);
  // City silhouette in the distance.
  c.fillStyle = "rgba(79,129,152,.65)";
  for (let i = 0; i < 8; i += 1) {
    const bw = 6 + ((i * 7) % 9);
    const bh = 6 + ((i * 5) % 11);
    c.fillRect(6 + i * 12, height - 3 - bh, bw, bh);
  }
  // Sun glint.
  c.fillStyle = "rgba(255,246,214,.55)";
  c.fillRect(8, 8, 12, 3);
  c.fillRect(8, 12, 5, 2);
  // Mullions.
  c.fillStyle = P.frame;
  c.fillRect(w / 2 - 2, 0, 4, height);
  c.fillRect(0, height / 2 - 2, w, 4);
  // Sill board along the bottom, following the wall slope.
  c.fillStyle = "rgba(43,26,39,.22)"; c.fillRect(-8, height + 5, w + 16, 3);
  c.fillStyle = P.frameHi; c.fillRect(-8, height + 2, w + 16, 3);
  c.fillStyle = "#fbe6b8"; c.fillRect(-8, height + 2, w + 16, 1);
  rect(c, w / 2 - 2, height + 2, 4, 3, P.frame);
  c.restore();
  // A little potted herb sitting on the right end of the sill.
  const lx = w - 11;
  drawSillPlant(c, Math.round(p.x) + lx, Math.round(p.y + 8) + height + 2 + 0.5 * lx);
}

/** A small potted herb for a window sill. (x, y) is the base of the pot. */
function drawSillPlant(c, x, y) {
  const s = 0.42;
  terracottaPot(c, x, y, s);
  const rimY = y - 22 * s;
  plantLeaf(c, x - 2, rimY, -0.78, 10, 4.2, LEAF_DARK, null);
  plantLeaf(c, x + 2, rimY, 0.78, 10, 4.2, LEAF_DARK, null);
  plantLeaf(c, x - 1, rimY, -0.38, 12, 4.6, LEAF_GREEN, "#2f4a35");
  plantLeaf(c, x + 1, rimY, 0.42, 12, 4.6, LEAF_MID, "#2f4a35");
  plantLeaf(c, x, rimY, 0.02, 13, 4.8, LEAF_LIGHT, "#3f6340");
}

function paintLeftWallDecor(c) {
  // Hanging sign mounted flush on the left wall (same -0.5 wall slope).
  const s = iso(0, 9.6, 43);
  c.save();
  c.translate(Math.round(s.x), Math.round(s.y));
  c.transform(1, -0.5, 0, 1, 0, 0);
  c.fillStyle = "rgba(43,26,39,.2)"; c.fillRect(1, 2, 44, 19);
  c.fillStyle = P.woodDark; c.fillRect(-2, -2, 44, 19);
  c.fillStyle = P.red; c.fillRect(0, 0, 40, 15);
  c.fillStyle = P.goldHi; c.fillRect(2, 2, 2, 2); c.fillRect(36, 2, 2, 2);
  c.fillStyle = P.cream; c.fillRect(4, 4, 5, 7);
  c.fillRect(12, 4, 3, 7); c.fillRect(18, 4, 6, 2); c.fillRect(18, 8, 6, 2);
  c.fillStyle = P.goldHi; c.fillRect(27, 4, 4, 7); c.fillRect(33, 4, 4, 7);
  c.restore();
  // Side shelf above the chalkboard on the right wall.
  const sh = iso(12.9, 0, 58);
  c.save();
  c.translate(Math.round(sh.x), Math.round(sh.y + 14));
  c.transform(1, 0.5, 0, 1, 0, 0);
  c.fillStyle = "rgba(43,26,39,.18)"; c.fillRect(2, 3, 46, 4);
  c.fillStyle = P.woodDark; c.fillRect(0, 0, 46, 4);
  c.fillStyle = P.woodHi; c.fillRect(0, 0, 46, 1);
  // Small brackets holding the shelf to the wall.
  c.fillStyle = P.woodDark; c.fillRect(4, 4, 2, 4); c.fillRect(38, 4, 2, 4);
  const books = ["#cb4c3c", "#e2a23a", "#57814f", "#4f8198", "#f1d6ab", "#6d6ca8", "#cb4c3c"];
  for (let i = 0; i < 7; i += 1) {
    c.fillStyle = books[i];
    c.fillRect(3 + i * 5, -10 + (i % 3), 4, 10 - (i % 3));
  }
  c.fillStyle = "#efe0c2"; c.fillRect(38, -5, 5, 5);
  c.restore();
  // Hanging pothos tucked into the top corner by the bunting: bracket, cords
  // and terracotta pot all connect, with vines spilling down beside the frames.
  const hp = iso(0, 0.05, 60);
  drawHangingPlant(c, Math.round(hp.x) - 4, Math.round(hp.y) - 2);
}

// ------------------------------------------------------------------ furniture

function box(c, gx, gy, w, d, h, top, left, right, z = 0) {
  const zt = z + h;
  const A = iso(gx, gy, zt), B = iso(gx + w, gy, zt), C = iso(gx + w, gy + d, zt), D = iso(gx, gy + d, zt);
  const Cb = iso(gx + w, gy + d, z), Db = iso(gx, gy + d, z), Bb = iso(gx + w, gy, z);
  poly(c, [D, C, Cb, Db], left);
  poly(c, [C, B, Bb, Cb], right);
  poly(c, [A, B, C, D], top);
}

function drawWorkstation(c, index, seat, agent, t, isLead) {
  const { gx, gy } = seat;
  const DW = 2.0;
  const DD = 0.86;
  const status = agent ? agent.status : "empty";
  const working = status === "working";
  const awaiting = status === "awaiting";
  const selected = agent && agent.selected;
  const accent = agent ? agent.accent : "#8d7a72";
  const bounce = working ? Math.sin(t * 7 + index) * 1.4 : 0;

  // Desk shadow.
  poly(c, [iso(gx - 0.12, gy + 0.08, 0), iso(gx + DW + 0.12, gy + 0.08, 0), iso(gx + DW + 0.12, gy + DD + 1.46, 0), iso(gx - 0.12, gy + DD + 1.46, 0)], "rgba(48,25,32,.20)");
  // Tea-stained rug under the lead desk.
  if (isLead) {
    poly(c, [iso(gx + 0.25, gy + 1.38, 0), iso(gx + 1.45, gy + 1.38, 0), iso(gx + 1.45, gy + 2.18, 0), iso(gx + 0.25, gy + 2.18, 0)], P.redDark);
    for (let k = 0; k < 4; k += 1) {
      const p = iso(gx + 0.45 + k * 0.24, gy + 1.68, 0);
      rect(c, p.x, p.y, 2, 2, P.goldHi);
    }
  }
  // Person behind the desk first.
  if (agent) {
    drawPerson(c, gx + 0.52, gy + 0.42, agent, t, index, bounce);
    const p = iso(gx + 0.52, gy + 0.42, 42);
    hits.push({ id: agent.id, x: p.x - 16, y: p.y - 12, w: 32, h: 44 });
  }
  // Desk.
  box(c, gx, gy + 0.42, DW, DD, 16, isLead ? "#d0925f" : P.woodTop, isLead ? "#85503a" : P.woodL, isLead ? "#683b32" : P.woodR, 0);
  // Top highlight strip and drawers on the left face.
  const e = iso(gx + 0.2, gy + 0.42 + DD, 16);
  c.strokeStyle = P.woodHi; c.lineWidth = 1;
  c.beginPath(); c.moveTo(iso(gx + 0.06, gy + 0.48, 16).x, iso(gx + 0.06, gy + 0.48, 16).y);
  c.lineTo(iso(gx + DW - 0.06, gy + 0.48, 16).x, iso(gx + DW - 0.06, gy + 0.48, 16).y); c.stroke();
  // Drawer pedestal on the right side of the desk.
  box(c, gx + DW - 0.52, gy + 0.46, 0.42, DD - 0.08, 12, "#b1764d", "#6a3d31", "#56302c", 0);
  rect(c, e.x + 4, e.y + 31, 3, 2, P.gold);
  rect(c, e.x + 4, e.y + 36, 3, 2, P.gold);

  // Monitor (screen faces the viewer, angled with iso top).
  const mon = iso(gx + 1.48, gy + 0.66, 16);
  drawMonitor(c, mon.x, mon.y, index, working, awaiting, accent, t, isLead);

  // Keyboard on desk.
  const kb = iso(gx + 0.98, gy + 0.98, 17);
  poly(c, [{ x: kb.x - 8, y: kb.y - 2 }, { x: kb.x + 8, y: kb.y - 2 }, { x: kb.x + 9, y: kb.y + 3 }, { x: kb.x - 7, y: kb.y + 3 }], "#e8dcc8", P.ink);
  for (let r = 0; r < 2; r += 1) for (let q = 0; q < 5; q += 1) rect(c, kb.x - 5.5 + q * 2.5, kb.y - 0.6 + r * 2, 1.5, 1, "#9d8a82");
  // Notebook, pencil and a mug near the front edge.
  const nb = iso(gx + 0.38, gy + 1.04, 17);
  rect(c, nb.x - 3, nb.y - 4, 9, 6, P.cream); rect(c, nb.x - 3, nb.y - 4, 9, 1, isLead ? P.red : accent); rect(c, nb.x - 1, nb.y - 1, 5, 1, "#c0b29f");
  const mug = iso(gx + 1.78, gy + 1.02, 17);
  rect(c, mug.x, mug.y - 4, 5, 5, isLead ? P.red : "#f1e6d2");
  rect(c, mug.x + 5, mug.y - 2, 1, 2, isLead ? P.red : "#f1e6d2");
  rect(c, mug.x + 1, mug.y - 4, 3, 1, "#4b2f2d");
  if (working) {
    for (let s = 0; s < 2; s += 1) {
      const sy = mug.y - 8 - ((t * 9 + s * 5) % 7);
      rect(c, mug.x + 1 + s * 2 + Math.sin(t * 3 + s) * 1, sy, 1, 2, "rgba(255,246,226,.65)");
    }
  }
  // Small desk lamp to the left of the monitor.
  if (index % 2 === 1) {
    const lx = iso(gx + 1.08, gy + 0.52, 16);
    rect(c, lx.x, lx.y - 9, 2, 9, P.woodDark);
    poly(c, [{ x: lx.x - 5, y: lx.y - 10 }, { x: lx.x + 5, y: lx.y - 10 }, { x: lx.x + 3, y: lx.y - 4 }, { x: lx.x - 3, y: lx.y - 4 }], isLead ? P.gold : accent);
    rect(c, lx.x - 2, lx.y - 9, 4, 1, P.cream);
  } else {
    const lp = iso(gx + 1.78, gy + 0.56, 16);
    rect(c, lp.x, lp.y - 3, 4, 4, "#c97c5a");
    rect(c, lp.x + 1, lp.y - 6, 2, 3, P.green);
    rect(c, lp.x + 3, lp.y - 8, 2, 4, P.greenHi);
  }
  // Little gold star on the lead's desk.
  if (isLead) {
    const st = iso(gx + 0.14, gy + 0.56, 16);
    rect(c, st.x, st.y - 2, 3, 3, P.goldHi);
    rect(c, st.x + 1, st.y - 5, 1, 5, P.gold);
  }
  // Selected halo on the floor.
  if (selected) {
    const p = iso(gx + 0.92, gy + 1.05, 0);
    c.save();
    c.globalAlpha = 0.55 + 0.25 * Math.sin(t * 3.5);
    c.strokeStyle = "#ffe29a"; c.lineWidth = 2;
    c.beginPath();
    c.ellipse(p.x, p.y + 2, 30, 15, 0, 0, Math.PI * 2);
    c.stroke();
    c.restore();
  }
}

function drawMonitor(c, x, y, index, working, awaiting, accent, t, isLead) {
  // Stand.
  rect(c, x - 8, y - 3, 16, 3, P.ink);
  rect(c, x - 2, y - 10, 4, 8, P.ink);
  // Body.
  rect(c, x - 12, y - 27, 24, 18, P.ink);
  rect(c, x - 10, y - 25, 20, 13, isLead ? "#453044" : P.screen);
  // Screen content: animated pixel code lines.
  const flicker = Math.sin(t * 2 + index * 1.7) * 0.08 + 0.08;
  c.globalAlpha = working ? 0.82 + flicker : 0.45;
  const lines = [P.screenGlow, "#f5cf6e", "#f1e6d2", "#e67e6b"];
  if (working) {
    for (let i = 0; i < 4; i += 1) {
      const w = 4 + ((index * 3 + i * 5 + Math.floor(t * 5 + i)) % 10);
      rect(c, x - 7, y - 23 + i * 3, w, 2, lines[(i + index) % 4]);
    }
  } else if (awaiting) {
    rect(c, x - 6, y - 22, 12, 7, "rgba(244,207,106,.35)");
    rect(c, x - 1, y - 21, 2, 5, P.goldHi);
  } else {
    for (let i = 0; i < 3; i += 1) rect(c, x - 7, y - 23 + i * 3.5, 6 + i * 3, 2, "rgba(255,246,226,.55)");
  }
  c.globalAlpha = 1;
  // Taskbar light and glow on desk.
  rect(c, x - 10, y - 13, 20, 2, accent);
  rect(c, x + 9, y - 24, 1, 1, "#7fd4c5");
  if (working) {
    c.fillStyle = "rgba(127,212,197,.11)";
    c.beginPath(); c.ellipse(x, y - 6, 19, 10, 0, 0, Math.PI * 2); c.fill();
  }
  if (awaiting) {
    const bob = Math.round(Math.sin(t * 6) * 1.5);
    rect(c, x + 11, y - 35 + bob, 10, 10, P.ink);
    rect(c, x + 13, y - 33 + bob, 6, 6, P.gold);
    rect(c, x + 15, y - 31 + bob, 1, 2, P.ink);
    rect(c, x + 15, y - 28 + bob, 1, 1, P.ink);
  }
}

function drawPerson(c, gx, gy, agent, t, index, bounce) {
  const p = iso(gx, gy, 28);
  const x = Math.round(p.x);
  const y = Math.round(p.y + bounce);
  const av = AVATARS[(agent.avatar + 0) % AVATARS.length] || AVATARS[0];
  const active = agent.status === "working";
  const accent = agent.accent;
  const INK = "#2b1b28";
  // Shadow on floor / chair hint.
  c.fillStyle = "rgba(43,27,40,.25)";
  c.beginPath(); c.ellipse(x, y + 28, 13, 5, 0, 0, Math.PI * 2); c.fill();
  // Chair back peeks behind the person.
  rect(c, x - 12, y + 12, 24, 22, "#4a2f3a");
  rect(c, x - 10, y + 14, 20, 12, accent);
  // Body (clipped by the desk later, so the lower part can overlap safely).
  rect(c, x - 9, y + 5, 18, 18, accent);
  rect(c, x - 9, y + 5, 18, 4, P.cream);
  rect(c, x - 9, y + 21, 18, 3, "rgba(0,0,0,.18)");
  rect(c, x - 1, y + 7, 2, 5, P.cream);
  rect(c, x - 12, y + 8 + (active ? Math.round(Math.sin(t * 9 + index) * 1) : 0), 3, 10, av.skin);
  rect(c, x + 9, y + 8 + (active ? Math.round(Math.cos(t * 9 + index) * 1) : 0), 3, 10, av.skin);
  // Typical 2.5-head pixel character. Head base.
  rect(c, x - 9, y - 12, 18, 18, av.skin);
  rect(c, x - 9, y + 2, 18, 4, av.shade);
  // Face.
  if (agent.status === "awaiting") {
    rect(c, x - 5, y - 4, 3, 2, INK);
    rect(c, x + 3, y - 4, 3, 2, INK);
    rect(c, x - 2, y + 1, 4, 1, "#8b3b3a");
  } else if (agent.status === "offline" || agent.status === "empty") {
    rect(c, x - 6, y - 3, 5, 1, INK);
    rect(c, x + 2, y - 3, 5, 1, INK);
    rect(c, x - 1, y + 1, 3, 1, "#8b3b3a");
  } else {
    rect(c, x - 6, y - 4, 3, 3, INK);
    rect(c, x + 3, y - 4, 3, 3, INK);
    rect(c, x - 6, y - 4, 1, 1, P.cream);
    rect(c, x + 3, y - 4, 1, 1, P.cream);
    rect(c, x - 2, y + 1, 4, 2, "#8b3b3a");
    rect(c, x - 3, y + 2, 6, 1, "#8b3b3a");
  }
  // Blush.
  rect(c, x - 8, y, 2, 2, "rgba(200,90,85,.45)");
  rect(c, x + 6, y, 2, 2, "rgba(200,90,85,.45)");
  // Hair.
  const h = av.hair, hs = av.hairShade;
  switch (av.style) {
    case "bun":
      rect(c, x - 9, y - 16, 18, 6, h); rect(c, x - 11, y - 14, 3, 8, h); rect(c, x + 8, y - 14, 3, 8, h);
      rect(c, x - 3, y - 21, 7, 6, h); rect(c, x - 1, y - 19, 3, 2, hs); rect(c, x - 7, y - 16, 7, 2, hs);
      break;
    case "curly":
      rect(c, x - 11, y - 16, 22, 8, h); rect(c, x - 13, y - 13, 5, 9, h); rect(c, x + 8, y - 13, 5, 9, h);
      rect(c, x - 9, y - 14, 3, 2, hs); rect(c, x + 1, y - 16, 4, 2, hs);
      break;
    case "bob":
      rect(c, x - 10, y - 16, 20, 6, h); rect(c, x - 12, y - 13, 5, 17, h); rect(c, x + 7, y - 13, 5, 17, h);
      rect(c, x - 6, y - 14, 6, 2, hs); rect(c, x - 12, y + 1, 5, 4, hs); rect(c, x + 7, y + 1, 5, 4, hs);
      break;
    case "long":
      rect(c, x - 10, y - 16, 20, 6, h); rect(c, x - 13, y - 13, 5, 24, h); rect(c, x + 8, y - 13, 5, 24, h);
      rect(c, x - 7, y - 14, 5, 2, hs); rect(c, x - 10, y + 5, 2, 6, hs); rect(c, x + 8, y + 5, 2, 6, hs);
      break;
    case "beard":
      rect(c, x - 9, y - 16, 18, 5, h); rect(c, x - 11, y - 14, 3, 9, h); rect(c, x + 8, y - 14, 3, 9, h);
      rect(c, x - 8, y + 3, 16, 8, h); rect(c, x - 2, y + 2, 4, 1, "#8b3b3a"); rect(c, x - 7, y + 9, 14, 2, hs);
      break;
    case "cap":
      rect(c, x - 9, y - 20, 18, 7, accent); rect(c, x - 11, y - 14, 25, 4, accent);
      rect(c, x - 8, y - 19, 6, 2, "rgba(255,255,255,.28)"); rect(c, x + 11, y - 13, 4, 3, hs);
      rect(c, x - 11, y - 11, 3, 4, h); rect(c, x + 8, y - 11, 3, 4, h);
      break;
    case "beanie":
      rect(c, x - 9, y - 21, 18, 7, accent); rect(c, x - 10, y - 16, 20, 5, hs);
      rect(c, x - 7, y - 20, 4, 2, "rgba(255,255,255,.28)"); rect(c, x - 1, y - 24, 4, 4, hs);
      rect(c, x - 11, y - 11, 3, 4, h); rect(c, x + 8, y - 11, 3, 4, h);
      break;
    default:
      rect(c, x - 9, y - 16, 18, 6, h); rect(c, x - 11, y - 14, 4, 7, h); rect(c, x - 4, y - 14, 6, 2, h);
      rect(c, x - 8, y - 14, 4, 2, hs); rect(c, x + 5, y - 15, 3, 1, hs);
  }
  if (av.glasses) {
    rect(c, x - 8, y - 5, 7, 1, INK); rect(c, x + 1, y - 5, 7, 1, INK); rect(c, x - 8, y - 1, 7, 1, INK); rect(c, x + 1, y - 1, 6, 1, INK);
    rect(c, x - 8, y - 5, 1, 5, INK); rect(c, x - 2, y - 5, 1, 5, INK); rect(c, x + 1, y - 5, 1, 5, INK); rect(c, x + 7, y - 5, 1, 5, INK);
    rect(c, x - 1, y - 3, 2, 1, INK);
  }
  if (av.extra === "headset") {
    rect(c, x - 13, y - 17, 26, 2, INK); rect(c, x - 15, y - 15, 4, 10, INK); rect(c, x - 15, y - 8, 3, 4, accent);
    rect(c, x + 11, y - 15, 4, 10, INK); rect(c, x + 9, y - 1, 5, 2, INK); rect(c, x + 8, y + 1, 3, 2, INK);
  }
  if (av.extra === "earring" && av.style !== "cap") rect(c, x + 10, y + 1, 2, 2, P.goldHi);
  // Typing arms over desk edge when working.
  if (active) {
    const tap = Math.round(Math.sin(t * 12 + index) * 2);
    rect(c, x - 8, y + 16 + tap, 7, 3, av.skin);
    rect(c, x + 2, y + 16 - tap, 7, 3, av.skin);
  }
  // Name tag / selected pointer above head.
  if (agent.selected) {
    const bob = Math.round(Math.sin(t * 3) * 2);
    rect(c, x - 4, y - 36 + bob, 9, 8, P.goldHi);
    rect(c, x - 2, y - 34 + bob, 5, 2, P.ink);
    rect(c, x - 2, y - 31 + bob, 5, 2, P.ink);
    rect(c, x - 1, y - 27 + bob, 3, 2, P.gold);
  }
}

function drawCoffeeBar(c, t) {
  const gx = 12.1, gy = 1.75;
  poly(c, [iso(gx - 0.2, gy + 0.1, 0), iso(gx + 2.5, gy + 0.1, 0), iso(gx + 2.5, gy + 1.3, 0), iso(gx - 0.2, gy + 1.3, 0)], "rgba(48,25,32,.2)");
  // Back cabinet (brick-ish base) plus wood counter.
  box(c, gx, gy, 2.5, 1.05, 15, P.woodTop, P.woodL, P.woodR, 0);
  const e = iso(gx, gy + 1.05, 0);
  for (let i = 0; i < 3; i += 1) {
    const px = e.x + 8 + i * 26, py = e.y + 22 + i * 13;
    rect(c, px, py + 4, 17, 14, "#8f583d"); rect(c, px + 6, py + 9, 5, 2, P.gold);
  }
  // Backsplash shelf and mugs.
  const wallX = iso(gx + 1.2, 0, 35).x, wallY = iso(gx + 1.2, 0, 35).y + 6;
  rect(c, wallX - 34, wallY, 68, 4, P.woodDark);
  rect(c, wallX - 34, wallY, 68, 1, P.woodHi);
  for (let i = 0; i < 5; i += 1) {
    rect(c, wallX - 27 + i * 13, wallY - 8, 7, 8, [P.cream, P.red, P.gold, "#6f9a8f", P.cream][i]);
    rect(c, wallX - 20 + i * 13, wallY - 5, 2, 3, [P.cream, P.red, P.gold, "#6f9a8f", P.cream][i]);
  }
  // Espresso machine.
  const m = iso(gx + 0.75, gy + 0.55, 15);
  rect(c, m.x - 15, m.y - 21, 30, 22, "#7a3b36");
  rect(c, m.x - 15, m.y - 21, 30, 3, "#a85343");
  rect(c, m.x - 11, m.y - 16, 13, 9, "#33232b");
  rect(c, m.x - 9, m.y - 14, 4, 4, P.goldHi);
  rect(c, m.x + 6, m.y - 16, 5, 8, "#d9c9b2");
  rect(c, m.x - 10, m.y - 6, 20, 4, P.ink);
  rect(c, m.x - 6, m.y - 2, 4, 4, P.cream);
  // Steam curls.
  for (let i = 0; i < 3; i += 1) {
    const sy = m.y - 24 - ((t * 11 + i * 7) % 14);
    rect(c, m.x - 5 + i * 4 + Math.sin(t * 2 + i) * 2, sy, 2, 3, `rgba(255,246,226,${0.55 - i * 0.08})`);
  }
  // Pastry dome.
  const d = iso(gx + 1.75, gy + 0.62, 15);
  rect(c, d.x - 10, d.y - 5, 20, 5, "#8d7a72");
  rect(c, d.x - 8, d.y - 10, 16, 5, "rgba(214,238,232,.75)");
  rect(c, d.x - 5, d.y - 8, 4, 3, P.gold); rect(c, d.x + 1, d.y - 9, 3, 4, "#b9654c");
  rect(c, d.x - 8, d.y - 11, 2, 2, "rgba(255,255,255,.8)");
  // Chalkboard menu above.
  const cb = iso(gx + 1.3, 0, 53);
  c.save(); c.translate(Math.round(cb.x), Math.round(cb.y + 16)); c.transform(1, 0.5, 0, 1, 0, 0);
  rect(c, -4, -4, 54, 34, P.frame);
  rect(c, 0, 0, 46, 26, "#33424a");
  rect(c, 5, 4, 22, 3, P.cream); rect(c, 5, 6, 13, 2, P.cream);
  for (let i = 0; i < 3; i += 1) { rect(c, 5, 11 + i * 5, 12 + i * 3, 2, i === 1 ? P.goldHi : "#a7c7c0"); rect(c, 35, 11 + i * 5, 6, 2, P.goldHi); }
  c.restore();
}

function drawLounge(c, t) {
  // A small mustard sofa and low table in the bottom-right corner.
  const gx = 10.1, gy = 8.0;
  poly(c, [iso(gx - 0.2, gy + 0.2, 0), iso(gx + 2.7, gy + 0.2, 0), iso(gx + 2.7, gy + 1.7, 0), iso(gx - 0.2, gy + 1.7, 0)], "rgba(48,25,32,.2)");
  box(c, gx, gy + 0.55, 2.4, 0.95, 14, "#d99a45", "#a26838", "#7f4f33", 0);
  box(c, gx, gy, 2.4, 0.42, 30, "#e2a950", "#b07640", "#8d5a39", 0);
  // Cushions.
  const c1 = iso(gx + 0.62, gy + 0.8, 15);
  rect(c, c1.x - 10, c1.y - 10, 18, 12, "#f0c675"); rect(c, c1.x - 10, c1.y - 10, 18, 2, "#f7d993");
  const c2 = iso(gx + 1.72, gy + 0.8, 15);
  rect(c, c2.x - 8, c2.y - 10, 18, 12, P.red); rect(c, c2.x - 8, c2.y - 10, 18, 2, P.redHi);
  // Arm rests.
  box(c, gx, gy + 0.42, 0.34, 1.08, 22, "#e2a950", "#b07640", "#8d5a39", 0);
  box(c, gx + 2.06, gy + 0.42, 0.34, 1.08, 22, "#e2a950", "#b07640", "#8d5a39", 0);
  // Round coffee table (ellipse top with iso feel).
  const tb = iso(gx + 1.25, gy + 1.95, 12);
  rect(c, tb.x - 3, tb.y - 4, 6, 12, P.woodDark);
  rect(c, tb.x - 13, tb.y - 10, 26, 7, "#7c4b37");
  c.fillStyle = "#d8a36d"; c.beginPath(); c.ellipse(tb.x, tb.y - 10, 16, 7, 0, 0, Math.PI * 2); c.fill();
  c.fillStyle = "#e7b981"; c.beginPath(); c.ellipse(tb.x, tb.y - 11, 13, 5, 0, 0, Math.PI * 2); c.fill();
  rect(c, tb.x - 6, tb.y - 16, 8, 3, P.cream); rect(c, tb.x + 4, tb.y - 16, 6, 4, P.red);
  // Warm standing lamp.
  const lp = iso(gx - 0.2, gy + 0.1, 0);
  rect(c, lp.x - 2, lp.y - 36, 3, 36, P.ink); rect(c, lp.x - 6, lp.y - 2, 11, 3, P.ink);
  poly(c, [{ x: lp.x - 11, y: lp.y - 46 }, { x: lp.x + 9, y: lp.y - 46 }, { x: lp.x + 13, y: lp.y - 34 }, { x: lp.x - 15, y: lp.y - 34 }], P.gold);
  rect(c, lp.x - 8, lp.y - 44, 4, 8, P.goldHi);
  const glow = 0.07 + 0.02 * Math.sin(t * 2);
  const gr = c.createRadialGradient(lp.x, lp.y - 16, 4, lp.x, lp.y - 16, 70);
  gr.addColorStop(0, `rgba(255,214,120,${glow + 0.08})`); gr.addColorStop(1, "rgba(255,214,120,0)");
  c.fillStyle = gr; c.fillRect(lp.x - 80, lp.y - 90, 160, 150);
}

function drawCat(c, t) {
  const p = iso(8.5, 9.6, 0);
  const x = Math.round(p.x), y = Math.round(p.y);
  const twitch = Math.sin(t * 1.3) > 0.92 ? 2 : 0;
  c.fillStyle = "rgba(43,27,40,.22)"; c.beginPath(); c.ellipse(x, y + 5, 15, 5, 0, 0, Math.PI * 2); c.fill();
  // Curled ginger cat.
  rect(c, x - 12, y - 6, 24, 11, "#d98a4c"); rect(c, x - 12, y - 6, 24, 3, "#eaa767");
  rect(c, x - 14, y - 2, 4, 7, "#c6763e");
  rect(c, x - 4, y - 12, 12, 9, "#e09253"); rect(c, x - 6, y - 15, 4, 4, "#d98a4c"); rect(c, x + 4, y - 15, 4, 4, "#d98a4c");
  rect(c, x - 3, y - 13, 2, 2, "#d98a4c");
  rect(c, x - 1, y - 9, 2, 1, P.ink); rect(c, x + 4, y - 9 + twitch * 0, 2, 1, P.ink);
  rect(c, x + 1, y - 7, 2, 1, "#8b3b3a");
  rect(c, x - 18, y - 1, 6, 3, "#eaa767"); rect(c, x - 19, y - 4, 3, 3, "#eaa767");
  rect(c, x + 10, y + 2, 6, 2, "#c6763e");
}

// ------------------------------------------------------------------ plants

const LEAF_DARK = "#38583d";
const LEAF_MID = "#4a7347";
const LEAF_GREEN = "#57814f";
const LEAF_LIGHT = "#7ba765";
const LEAF_LIME = "#9cc27f";
const STEM = "#3c5a3c";
const POT_BODY = "#c26a4d";
const POT_SHADE = "#a95341";
const POT_HI = "#e28b63";
const POT_DARK = "#8d483e";
const POT_SOIL = "#5a372f";

/** A broad pointed leaf. angle 0 points straight up; positive turns right. */
function plantLeaf(c, x, y, angle, len, width, fill, vein) {
  if (len < 1 || width < 0.5) return;
  c.save();
  c.translate(x, y);
  c.rotate(angle);
  c.beginPath();
  c.moveTo(0, 0);
  c.bezierCurveTo(width, -len * 0.22, width * 0.86, -len * 0.72, 0, -len);
  c.bezierCurveTo(-width * 0.86, -len * 0.72, -width, -len * 0.22, 0, 0);
  c.fillStyle = fill;
  c.fill();
  if (vein) {
    c.strokeStyle = vein;
    c.lineWidth = 1;
    c.globalAlpha = 0.6;
    c.beginPath();
    c.moveTo(0, -1.5);
    c.lineTo(0, -len * 0.8);
    c.moveTo(0, -len * 0.34);
    c.lineTo(width * 0.42, -len * 0.5);
    c.moveTo(0, -len * 0.34);
    c.lineTo(-width * 0.42, -len * 0.5);
    c.stroke();
    c.globalAlpha = 1;
  }
  c.restore();
}

function plantStem(c, x1, y1, cx, cy, x2, y2, width) {
  c.strokeStyle = STEM;
  c.lineWidth = width;
  c.lineCap = "round";
  c.beginPath();
  c.moveTo(x1, y1);
  c.quadraticCurveTo(cx, cy, x2, y2);
  c.stroke();
}

/** A warm terracotta pot with a saucer, rim, and a peek of soil. */
function terracottaPot(c, x, y, s) {
  c.fillStyle = "rgba(43,27,40,.2)";
  c.beginPath(); c.ellipse(x, y + 2 * s, 19 * s, 6 * s, 0, 0, Math.PI * 2); c.fill();
  c.fillStyle = POT_DARK;
  c.beginPath(); c.ellipse(x, y + 1 * s, 12 * s, 4 * s, 0, 0, Math.PI * 2); c.fill();
  poly(c, [
    { x: x - 12 * s, y: y - 16 * s }, { x: x + 12 * s, y: y - 16 * s },
    { x: x + 9 * s, y: y + 1 * s }, { x: x - 9 * s, y: y + 1 * s },
  ], POT_BODY);
  poly(c, [
    { x: x + 2 * s, y: y - 16 * s }, { x: x + 12 * s, y: y - 16 * s },
    { x: x + 9 * s, y: y + 1 * s }, { x: x + 2 * s, y: y + 1 * s },
  ], POT_SHADE);
  rect(c, x - 14 * s, y - 21 * s, 28 * s, 6 * s, POT_SHADE);
  rect(c, x - 14 * s, y - 21 * s, 28 * s, 2 * s, POT_HI);
  rect(c, x - 14 * s, y - 16 * s, 28 * s, 1.5 * s, POT_DARK);
  rect(c, x - 10 * s, y - 22.5 * s, 20 * s, 2.5 * s, POT_SOIL);
  rect(c, x - 7 * s, y - 22 * s, 3 * s, 1, "#7a4c3c");
  rect(c, x + 3 * s, y - 21 * s, 2 * s, 1, "#7a4c3c");
}

/** A trailing pothos in a small hanging pot. (x, y) is the bracket plate. */
function drawHangingPlant(c, x, y) {
  // Bracket: wall plate, arm reaching out to the right, and a brace.
  rect(c, x - 1, y - 4, 5, 11, P.woodDark);
  rect(c, x - 1, y - 4, 5, 2, P.woodHi);
  rect(c, x + 3, y - 2, 18, 3, P.woodDark);
  rect(c, x + 3, y - 2, 18, 1, P.woodHi);
  poly(c, [{ x: x + 4, y: y + 1 }, { x: x + 11, y: y + 1 }, { x: x + 4, y: y + 8 }], P.woodDark);
  // Cords from the arm down to the pot rim.
  const px = x + 13;
  const py = y + 18;
  rect(c, px - 8, y + 1, 1, py - y - 1, "#8a6a4a");
  rect(c, px + 7, y + 1, 1, py - y - 1, "#8a6a4a");
  // Trailing vines hang behind the pot rim and spill over both sides.
  const vines = [
    { tx: px - 13, len: 22, side: -1, back: true },
    { tx: px + 12, len: 19, side: 1, back: true },
    { tx: px - 6, len: 34, side: -1, back: false },
    { tx: px + 6, len: 28, side: 1, back: false },
  ];
  for (const v of vines) {
    const sx = px + v.side * 4;
    const sy = py + 1;
    const by = sy + v.len;
    c.strokeStyle = v.back ? "#2f4a35" : STEM;
    c.lineWidth = 1.4;
    c.lineCap = "round";
    c.beginPath();
    c.moveTo(sx, sy);
    c.bezierCurveTo(sx + v.side * 6, sy + v.len * 0.3, v.tx - v.side * 2, sy + v.len * 0.72, v.tx, by);
    c.stroke();
    const count = Math.max(3, Math.round(v.len / 6.5));
    for (let i = 0; i < count; i += 1) {
      const k = (i + 0.9) / (count + 0.3);
      const lx = sx + (v.tx - sx) * k + Math.sin(k * Math.PI) * v.side * 4;
      const ly = sy + v.len * k;
      const outward = Math.PI - v.side * 0.6;
      const angle = i % 2 === 0 ? outward : Math.PI - v.side * 0.18;
      const palette = v.back
        ? [LEAF_DARK, LEAF_MID]
        : [LEAF_GREEN, LEAF_LIGHT, LEAF_MID];
      const fill = palette[(i + (v.back ? 0 : 1)) % palette.length];
      plantLeaf(c, lx, ly, angle, 9, 4.2, fill, null);
    }
  }
  // Pot: a small terracotta cup with rim and shade.
  poly(c, [
    { x: px - 9, y: py + 2 }, { x: px + 9, y: py + 2 },
    { x: px + 7, y: py + 12 }, { x: px - 7, y: py + 12 },
  ], POT_BODY);
  poly(c, [
    { x: px + 1, y: py + 2 }, { x: px + 9, y: py + 2 },
    { x: px + 7, y: py + 12 }, { x: px + 1, y: py + 12 },
  ], POT_SHADE);
  rect(c, px - 10, py - 1, 20, 3, POT_HI);
  rect(c, px - 10, py + 2, 20, 1, POT_DARK);
  rect(c, px - 10, py - 1, 20, 1, "#efab7b");
  // Bright leaves spilling over the rim in front.
  plantLeaf(c, px - 6, py + 1, -1.95, 11, 4.5, LEAF_LIGHT, "#3f6340");
  plantLeaf(c, px + 5, py + 1, 1.95, 12, 4.5, LEAF_GREEN, "#2f4a35");
  plantLeaf(c, px - 2, py, -0.85, 10, 4.6, LEAF_MID, "#2f4a35");
  plantLeaf(c, px + 2, py, 0.75, 11, 4.8, LEAF_LIME, "#56814f");
  plantLeaf(c, px - 1, py - 1, -0.2, 12, 5, LEAF_GREEN, "#2f4a35");
}

function drawPlant(c, gx, gy, big, t) {
  const p = iso(gx, gy, 0);
  const x = Math.round(p.x), y = Math.round(p.y + 6);
  const s = big ? 1 : 0.72;
  terracottaPot(c, x, y, s);

  // The whole canopy sways a hair, anchored at the soil.
  const sway = Math.sin(t * 1.3 + gx) * 0.035;
  const baseY = y - 20 * s;
  const stems = [[0, -26, 0, 0], [-5, -22, -0.18, -0.5], [5, -22, 0.18, 0.5], [-10, -13, -0.3, -0.8], [10, -13, 0.3, 0.8]];
  c.save();
  c.translate(x, baseY);
  c.rotate(sway);
  for (const [ex, ey, , side] of stems) {
    plantStem(c, side * 1.5 * s, 3 * s, ex * 0.3 * s, ey * 0.65 * s, ex * s, ey * s, Math.max(1.4, 2.2 * s));
  }
  // Back (dark) leaves first, bright young leaves on top.
  // [dx, dy, angle, length, width, fill, vein]
  const leaves = [
    [-4, -24, -0.6, 16, 6, LEAF_DARK, null],
    [4, -25, 0.58, 17, 6, LEAF_DARK, null],
    [-10, -14, -1.05, 14, 5.5, LEAF_DARK, null],
    [10, -15, 1.02, 14, 5.5, LEAF_DARK, null],
    [0, -27, 0.02, 19, 7, LEAF_GREEN, "#2f4a35"],
    [-3, -20, -0.36, 16, 6.5, LEAF_MID, "#2f4a35"],
    [3, -20, 0.38, 16, 6.5, LEAF_MID, "#2f4a35"],
    [-8, -12, -0.88, 13, 5, LEAF_LIGHT, "#3f6340"],
    [7, -13, 0.84, 13, 5, LEAF_LIGHT, "#3f6340"],
    [-1, -16, -0.06, 15, 5.5, LEAF_LIME, "#56814f"],
  ];
  for (const [dx, dy, angle, len, width, fill, vein] of leaves) {
    plantLeaf(c, dx * s, dy * s, angle, len * s, width * s, fill, vein);
  }
  c.restore();
}

function drawCooler(c, gx, gy) {
  const p = iso(gx, gy, 0);
  const x = Math.round(p.x), y = Math.round(p.y);
  rect(c, x - 9, y - 36, 18, 36, "#e8ded0"); rect(c, x - 9, y - 36, 18, 3, "#fff8ec"); rect(c, x - 9, y - 4, 18, 4, "#5d4a4e");
  rect(c, x - 6, y - 24, 12, 9, "#7c8f9a"); rect(c, x - 3, y - 22, 2, 5, P.blue); rect(c, x + 2, y - 22, 2, 5, P.red);
  rect(c, x - 6, y - 44, 12, 9, "rgba(140,194,207,.85)"); rect(c, x - 6, y - 44, 12, 2, "rgba(255,255,255,.6)");
  rect(c, x - 9, y - 42, 3, 8, "#8cc2cf"); rect(c, x + 6, y - 42, 3, 8, "#8cc2cf");
}

function drawPrinter(c, gx, gy) {
  const p = iso(gx, gy, 0);
  const x = Math.round(p.x), y = Math.round(p.y + 4);
  rect(c, x - 13, y - 13, 26, 14, "#d9d0c2"); rect(c, x - 13, y - 13, 26, 3, "#f4ece0"); rect(c, x - 10, y, 20, 2, "#5d4a4e");
  rect(c, x - 9, y - 8, 18, 3, P.screen); rect(c, x - 9, y - 8, 5, 2, P.screenGlow);
  rect(c, x - 7, y - 18, 14, 6, P.cream); rect(c, x - 5, y - 16, 10, 1, "#b9ada0"); rect(c, x - 5, y - 13, 7, 1, "#b9ada0");
  rect(c, x + 9, y - 6, 3, 2, P.greenHi);
}

function drawCabinet(c, gx, gy) {
  const p = iso(gx, gy, 0);
  const x = Math.round(p.x), y = Math.round(p.y);
  c.fillStyle = "rgba(43,27,40,.2)"; c.beginPath(); c.ellipse(x, y + 4, 22, 8, 0, 0, Math.PI * 2); c.fill();
  // A friendly two-tone filing cabinet.
  rect(c, x - 17, y - 38, 34, 40, "#5f7f86");
  rect(c, x - 17, y - 38, 34, 4, "#88aab0");
  rect(c, x - 17, y - 19, 34, 2, "#3f5b63");
  for (let d = 0; d < 2; d += 1) {
    rect(c, x - 13, y - 34 + d * 19, 26, 14, "#70939a");
    rect(c, x - 13, y - 34 + d * 19, 26, 2, "#93b6ba");
    rect(c, x - 4, y - 28 + d * 19, 8, 2, P.gold);
  }
  // A pile of folders, and a small trailing plant beside them.
  rect(c, x - 13, y - 48, 12, 10, P.cream); rect(c, x - 13, y - 48, 2, 10, P.red);
  rect(c, x - 11, y - 45, 10, 1, "#c9bcae");
  rect(c, x + 2, y - 44, 9, 6, "#c77a5d"); rect(c, x + 2, y - 44, 9, 1, "#e0a07f");
  drawCabinetPlant(c, x + 9, y - 38);
}

/** A little potted pothos on the filing cabinet, trailing down its side. */
function drawCabinetPlant(c, x, y) {
  // Back leaves first, fanning up out of the pot.
  plantLeaf(c, x - 2, y - 9, -0.72, 10, 4.2, LEAF_DARK, null);
  plantLeaf(c, x + 2, y - 9, 0.74, 10, 4.2, LEAF_DARK, null);
  // Short vine tumbling down the cabinet's right edge.
  c.strokeStyle = STEM;
  c.lineWidth = 1.2;
  c.lineCap = "round";
  c.beginPath();
  c.moveTo(x + 3, y - 8);
  c.bezierCurveTo(x + 10, y - 6, x + 9, y + 6, x + 11, y + 15);
  c.stroke();
  const vine = [
    [x + 7, y - 4, 0.95, 7, 3.4, LEAF_GREEN],
    [x + 9, y + 1, 1.25, 6.5, 3.2, LEAF_DARK],
    [x + 8, y + 6, 0.55, 7, 3.4, LEAF_LIGHT],
    [x + 11, y + 10, 1.2, 6.5, 3.2, LEAF_MID],
    [x + 10, y + 14, 0.5, 6.5, 3.2, LEAF_GREEN],
  ];
  for (const [lx, ly, angle, len, width, fill] of vine) {
    plantLeaf(c, lx, ly, angle, len, width, fill, null);
  }
  // Terracotta pot.
  poly(c, [
    { x: x - 5, y: y - 8 }, { x: x + 5, y: y - 8 },
    { x: x + 4, y: y }, { x: x - 4, y: y },
  ], POT_BODY);
  poly(c, [{ x: x + 1, y: y - 8 }, { x: x + 5, y: y - 8 }, { x: x + 4, y }, { x: x + 1, y }], POT_SHADE);
  rect(c, x - 6, y - 10, 12, 3, POT_HI);
  rect(c, x - 6, y - 8, 12, 1, POT_DARK);
  // Bright young leaves in front.
  plantLeaf(c, x, y - 10, 0.06, 11, 4.6, LEAF_GREEN, "#2f4a35");
  plantLeaf(c, x - 1, y - 10, -0.42, 9.5, 4.2, LEAF_LIGHT, "#3f6340");
  plantLeaf(c, x + 1, y - 10, 0.48, 9.5, 4.2, LEAF_MID, "#2f4a35");
}

function drawBoxes(c, gx, gy, t) {
  const p = iso(gx, gy, 0);
  const x = Math.round(p.x), y = Math.round(p.y);
  c.fillStyle = "rgba(43,27,40,.18)"; c.beginPath(); c.ellipse(x, y + 4, 28, 10, 0, 0, Math.PI * 2); c.fill();
  const bob = Math.round(Math.sin(t * 1.8) * 1);
  for (let i = 0; i < 3; i += 1) {
    const bx = x - 24 + i * 15, by = y - 8 - (i === 1 ? 10 : 0) + (i === 2 ? bob : 0);
    rect(c, bx, by, 20, 16, "#c98f5a");
    rect(c, bx, by, 20, 3, "#e2b17c");
    rect(c, bx + 8, by, 3, 16, "#e8cf9d");
    rect(c, bx + 2, by + 5, 4, 4, P.cream);
  }
  rect(c, x - 18, y - 30, 18, 12, "#b6784c"); rect(c, x - 18, y - 30, 18, 2, "#d9a26f"); rect(c, x - 11, y - 30, 3, 12, "#e8cf9d");
}

function drawBeanbag(c, gx, gy) {
  const p = iso(gx, gy, 0);
  const x = Math.round(p.x), y = Math.round(p.y);
  c.fillStyle = "#748f81"; c.beginPath(); c.ellipse(x, y + 1, 21, 11, 0, 0, Math.PI * 2); c.fill();
  c.fillStyle = "#8fae9c"; c.beginPath(); c.ellipse(x - 2, y - 3, 17, 9, 0, 0, Math.PI * 2); c.fill();
  c.fillStyle = "rgba(255,255,255,.16)"; c.beginPath(); c.ellipse(x - 6, y - 5, 8, 4, 0, 0, Math.PI * 2); c.fill();
  rect(c, x + 12, y - 2, 4, 4, "#576e63");
}
