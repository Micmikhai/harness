/* ==========================================================================
   ICONS  (src/web/public/icons.js)
   Small inline SVG icons for the office UI. Every icon is built with
   createElementNS (no innerHTML) and inherits the current text colour.
   ========================================================================== */

const PATHS = {
  send: ["M12 19V5", "m5 12 7-7 7 7"],
  stop: ["M7 7h10v10H7z"],
  plus: ["M12 5v14", "M5 12h14"],
  check: ["m5 12 4 4L19 7"],
  x: ["M6 6l12 12", "M18 6 6 18"],
  undo: ["M9 14 4 9l5-5", "M4 9h10a6 6 0 0 1 0 12h-3"],
  compact: ["M8 3v5H3", "M16 3v5h5", "M8 21v-5H3", "M16 21v-5h5"],
  folder: ["M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"],
  alert: ["M12 3 2.5 20h19Z", "M12 9v5", "M12 17.5v.01"],
  info: ["M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z", "M12 11v5", "M12 8v.01"],
  search: ["M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14Z", "m20 20-4-4"],
  eye: ["M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12Z", "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z"],
  pencil: ["M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16Z", "m14 6 4 4"],
  terminal: ["M4 5h16v14H4z", "m7 9 3 3-3 3", "M13 15h4"],
  list: ["M8 6h12", "M8 12h12", "M8 18h12", "M4 6v.01", "M4 12v.01", "M4 18v.01"],
  switch: ["M4 8h13", "m14 5 3 3-3 3", "M20 16H7", "m10 13-3 3 3 3"],
  copy: ["M9 9h9v9H9z", "M15 5H6a1 1 0 0 0-1 1v9"],
  dot: ["M12 10a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z"],
  chevron: ["m6 9 6 6 6-6"],
  chat: ["M4 5h16v11H9l-5 4V5Z", "M8 9h8", "M8 12h5"],
  tasks: ["M5 4h14v16H5z", "m8 9 2 2 4-4", "M8 15h8"],
  activity: ["M3 12h4l2.5-6 4 12 2.5-6H21"],
  office: ["M4 20V6l8-3 8 3v14", "M9 20v-5h6v5", "M8 9h2", "M14 9h2", "M8 12h2", "M14 12h2"],
  sparkles: ["m12 3 1.6 4.4L18 9l-4.4 1.6L12 15l-1.6-4.4L6 9l4.4-1.6Z", "m18.5 14 .8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8Z", "m5 15 .6 1.6 1.6.6-1.6.6L5 19.4l-.6-1.6-1.6-.6 1.6-.6Z"],
  users: ["M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z", "M2 21a7 7 0 0 1 14 0", "M17 4a4 4 0 0 1 0 7", "M19 15a6 6 0 0 1 3 6"],
  clock: ["M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z", "M12 7v5l3 2"],
  coffee: ["M4 8h13v6a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5Z", "M17 9h2a2.5 2.5 0 0 1 0 5h-2", "M8 3v2", "M12 3v2"],
  arrowUpRight: ["M7 17 17 7", "M8 7h9v9"],
  settings: ["M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z", "M19 12a7 7 0 0 0-.1-1.2l2-1.5-2-3.4-2.3.9a7 7 0 0 0-2-1.2L14.3 3h-4L9.9 5.6a7 7 0 0 0-2 1.2l-2.3-.9-2 3.4 2 1.5a7 7 0 0 0 0 2.4l-2 1.5 2 3.4 2.3-.9a7 7 0 0 0 2 1.2l.4 2.6h4l.4-2.6a7 7 0 0 0 2-1.2l2.3.9 2-3.4-2-1.5c.1-.4.1-.8.1-1.2Z"],
  key: ["M14 7a4 4 0 1 0-3.5 4L9 12.5H7V15H4v3h5l5-5.5a4 4 0 0 0 0-5.5Z"],
  palette: ["M12 3a9 9 0 1 0 0 18h1.5a2 2 0 0 0 0-4H12a2 2 0 0 1 0-4h4a5 5 0 0 0 5-5c0-3-4-5-9-5Z", "M7.5 10.5h.01", "M9.5 6.5h.01", "M14.5 6.5h.01"],
  arrowDown: ["M12 5v14", "m5 12 7 7 7-7"],
  rotate: ["M4 12a8 8 0 1 0 2.5-5.8", "M4 4v4h4"],
  menu: ["M4 7h16", "M4 12h16", "M4 17h16"],
  heart: ["M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10Z"],
};

export function icon(name, size = 18) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.8");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const d of PATHS[name] || PATHS.dot) {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

/** Pixel-art brand mark: a little monitor with a warm spark. */
export function brandMark(size = 38) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("shape-rendering", "crispEdges");
  svg.setAttribute("aria-hidden", "true");
  const cells = [
    // outline
    [2, 1, 12, 10, "#241522"], [3, 2, 10, 8, "#241522"],
    // screen
    [3, 3, 10, 6, "#e9d4aa"], [4, 4, 8, 4, "#d8563a"], [5, 5, 3, 1, "#f4d26a"],
    [8, 5, 3, 1, "#f5e7c8"], [5, 6, 2, 1, "#f5e7c8"], [9, 6, 2, 1, "#9acfc5"],
    // stand
    [7, 11, 2, 2, "#241522"], [5, 13, 6, 2, "#241522"], [6, 13, 4, 1, "#e9d4aa"],
    // spark
    [13, 2, 2, 2, "#f4d26a"], [14, 1, 1, 1, "#f4d26a"], [14, 4, 1, 1, "#f4d26a"],
    [15, 2, 1, 1, "#f4d26a"], [1, 11, 1, 2, "#9acfc5"], [13, 12, 1, 2, "#9acfc5"],
  ];
  for (const [x, y, w, h, fill] of cells) {
    const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    rect.setAttribute("x", String(x));
    rect.setAttribute("y", String(y));
    rect.setAttribute("width", String(w));
    rect.setAttribute("height", String(h));
    rect.setAttribute("fill", fill);
    svg.append(rect);
  }
  return svg;
}
