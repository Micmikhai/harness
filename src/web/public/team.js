/* ==========================================================================
   TEAM  (src/web/public/team.js)
   The people who sit in the office.

   A "teammate" is the friendly face of one real Harness session. This file
   holds the role presets, the tiny pixel-portrait generator and the browser
   storage that remembers which name / role / face belongs to which session.

   Nothing here talks to the server. app.js creates the session first and
   then calls makeIdentity() for it.
   ========================================================================== */

export const ROLE_PRESETS = {
  lead: {
    label: "Orchestrator",
    blurb: "Keeps the floor moving and answers you directly.",
    color: "#d8563a",
    avatar: 0,
    defaultName: "Nova",
    suggestions: [
      "Walk me through this project and what needs attention",
      "Pick the most useful next task and get it started",
      "Review the workspace for loose ends",
    ],
  },
  researcher: {
    label: "Researcher",
    blurb: "Digs through the codebase and gathers the source material.",
    color: "#3f817a",
    avatar: 1,
    defaultName: "Milo",
    suggestions: [
      "Map out how this project is organised",
      "Find where a feature is implemented",
      "Look for docs, examples and tests that explain this repo",
    ],
  },
  writer: {
    label: "Writer",
    blurb: "Turns rough notes into clear docs, copy and replies.",
    color: "#d99a32",
    avatar: 2,
    defaultName: "Jules",
    suggestions: [
      "Write a clear README for this project",
      "Turn these notes into a short guide",
      "Draft a friendly update for the team",
    ],
  },
  analyst: {
    label: "Analyst",
    blurb: "Checks the numbers, spots patterns and reviews logic.",
    color: "#6d6ca8",
    avatar: 3,
    defaultName: "Pip",
    suggestions: [
      "Review this code for bugs and edge cases",
      "Summarise what changed recently",
      "Check the tests and tell me what is missing",
    ],
  },
  designer: {
    label: "Designer",
    blurb: "Shapes the interface and keeps the details consistent.",
    color: "#c86f90",
    avatar: 4,
    defaultName: "Wren",
    suggestions: [
      "Audit the UI for layout and accessibility issues",
      "Polish this page and keep the style consistent",
      "Sketch a simpler flow for this feature",
    ],
  },
  engineer: {
    label: "Engineer",
    blurb: "Implements changes, runs tests and fixes what breaks.",
    color: "#5e8a4f",
    avatar: 5,
    defaultName: "Otto",
    suggestions: [
      "Run the test suite and fix any failures",
      "Refactor the messiest part of this module",
      "Add the feature we discussed and verify it works",
    ],
  },
  custom: {
    label: "Teammate",
    blurb: "A fresh desk for whatever you need next.",
    color: "#8c6f5c",
    avatar: 6,
    defaultName: "Remy",
    suggestions: [
      "Take a look around the project and tell me what you find",
      "Help me plan the next piece of work",
      "What would you improve first?",
    ],
  },
};

export const ROLE_ORDER = ["lead", "researcher", "writer", "analyst", "designer", "engineer", "custom"];
export const CREW_SEED_ROLES = ["researcher", "writer", "analyst", "designer"];

/** Hair / skin / accessory presets. office.js draws the same people in pixels. */
export const AVATARS = [
  { skin: "#f1c7a1", shade: "#d7a27c", hair: "#3b2630", hairShade: "#291923", style: "part", glasses: false, extra: "headset" },
  { skin: "#c58a63", shade: "#a56d4c", hair: "#2a1b22", hairShade: "#1b1117", style: "curly", glasses: true, extra: "none" },
  { skin: "#f4d2b3", shade: "#d9b08d", hair: "#b0543b", hairShade: "#853a2b", style: "bob", glasses: false, extra: "none" },
  { skin: "#8f5c3f", shade: "#74472e", hair: "#271a20", hairShade: "#170e13", style: "bun", glasses: false, extra: "earring" },
  { skin: "#e9b791", shade: "#cb9670", hair: "#6b416d", hairShade: "#4d2b51", style: "long", glasses: false, extra: "none" },
  { skin: "#f0c9a6", shade: "#d6aa84", hair: "#9aa0a8", hairShade: "#6e747c", style: "beard", glasses: true, extra: "none" },
  { skin: "#b8764f", shade: "#995e3c", hair: "#2c1e24", hairShade: "#1a1015", style: "cap", glasses: false, extra: "none" },
  { skin: "#f1c3a0", shade: "#d6a480", hair: "#4b3028", hairShade: "#34201b", style: "beanie", glasses: true, extra: "none" },
];

export const AVATAR_COUNT = AVATARS.length;
export const ACCENT_SWATCHES = [
  "#d8563a",
  "#3f817a",
  "#d99a32",
  "#6d6ca8",
  "#c86f90",
  "#5e8a4f",
  "#4c73a8",
  "#8c6f5c",
];

const STORAGE_KEY = "harness-hq.team.v1";
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

export function rolePreset(roleId) {
  return ROLE_PRESETS[roleId] || ROLE_PRESETS.custom;
}

export function makeIdentity({ roleId = "custom", name, avatar, accent } = {}) {
  const preset = rolePreset(roleId);
  const resolvedRole = ROLE_PRESETS[roleId] ? roleId : "custom";
  return {
    roleId: resolvedRole,
    name: cleanName(name) || preset.defaultName,
    avatar: Number.isInteger(avatar) ? clampAvatar(avatar) : preset.avatar,
    accent: HEX_COLOR.test(accent || "") ? accent : preset.color,
  };
}

export function cleanName(value) {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 24);
}

export function clampAvatar(index) {
  const n = Number(index);
  return Number.isInteger(n) && n >= 0 && n < AVATAR_COUNT ? n : 0;
}

export function loadTeamStore() {
  const empty = { seeded: false, order: [], identities: {} };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return empty;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return empty;
    const identities = {};
    if (parsed.identities && typeof parsed.identities === "object") {
      for (const [id, value] of Object.entries(parsed.identities)) {
        if (!value || typeof value !== "object") continue;
        identities[id] = makeIdentity(value);
      }
    }
    const order = Array.isArray(parsed.order) ? parsed.order.filter((id) => typeof id === "string") : [];
    return { seeded: Boolean(parsed.seeded), order, identities };
  } catch {
    return empty;
  }
}

export function saveTeamStore(team) {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ seeded: Boolean(team.seeded), order: team.order, identities: team.identities }),
    );
    return true;
  } catch {
    return false;
  }
}

/** Pick the next unused role preset for a session that has no identity yet. */
export function nextIdentityFor(team, takenNames = new Set()) {
  const usedRoles = new Set(Object.values(team.identities).map((identity) => identity.roleId));
  const unused = ROLE_ORDER.filter((roleId) => !usedRoles.has(roleId));
  const roleId = unused[0] || "custom";
  const preset = rolePreset(roleId);
  let name = preset.defaultName;
  if (takenNames.has(name.toLowerCase()) || usedRoles.has(roleId)) {
    const stem = preset.defaultName;
    let n = 2;
    while (takenNames.has(`${stem} ${n}`.toLowerCase())) n += 1;
    name = `${stem} ${n}`;
  }
  return makeIdentity({ roleId, name, avatar: preset.avatar, accent: preset.color });
}

// ------------------------------------------------------------------ portraits

const portraitCache = new Map();

/**
 * A 16x16 pixel portrait as an SVG data URL. Transparent background so the
 * surrounding button can tint it with the teammate's accent colour.
 */
export function portraitUrl(identity, options = {}) {
  const avatarIndex = clampAvatar(identity && identity.avatar);
  const accent = HEX_COLOR.test((identity && identity.accent) || "") ? identity.accent : ROLE_PRESETS.custom.color;
  const key = `${avatarIndex}|${accent}|${options.mono ? "m" : "c"}`;
  const cached = portraitCache.get(key);
  if (cached) return cached;

  const av = AVATARS[avatarIndex];
  const shapes = [];
  const add = (x, y, w, h, fill) => shapes.push({ x, y, w, h, fill });
  const INK = "#2a1a26";
  const WHITE = "#fff7e6";

  // Shoulders and outfit.
  add(3, 15, 10, 1, INK);
  add(4, 13, 8, 2, accent);
  add(3, 14, 1, 2, INK);
  add(12, 14, 1, 2, INK);
  add(5, 13, 1, 2, "rgba(0,0,0,.18)");
  add(10, 13, 1, 2, "rgba(0,0,0,.18)");
  add(7, 12, 2, 2, WHITE);

  // Neck.
  add(6, 11, 4, 2, av.shade);
  add(6, 11, 4, 1, "rgba(42,26,38,.22)");

  // Head silhouette and face.
  add(3, 3, 10, 9, INK);
  add(4, 4, 8, 8, av.skin);
  add(4, 10, 8, 2, av.shade);
  add(4, 4, 8, 2, av.skin);
  add(3, 6, 1, 2, av.skin);
  add(12, 6, 1, 2, av.skin);

  // Eyes.
  if (options.wink) {
    add(3, 7, 2, 1, INK);
    add(9, 7, 2, 1, INK);
  } else {
    add(3, 6, 2, 2, INK);
    add(10, 6, 2, 2, INK);
    add(3, 5, 1, 1, WHITE);
    add(10, 5, 1, 1, WHITE);
  }
  add(7, 9, 2, 1, av.shade);
  add(7, 10, 2, 1, "#8b3b3a");

  // Hair and accessories drawn on top of the face.
  drawHair(add, av, accent);

  if (av.glasses) {
    add(2, 6, 4, 1, INK);
    add(2, 8, 4, 1, INK);
    add(2, 6, 1, 3, INK);
    add(5, 6, 1, 3, INK);
    add(8, 6, 1, 3, INK);
    add(8, 6, 4, 1, INK);
    add(8, 8, 4, 1, INK);
    add(11, 6, 1, 3, INK);
    add(6, 7, 2, 1, INK);
  }
  if (av.extra === "earring") add(13, 8, 1, 1, "#f2c14e");
  if (av.extra === "headset") {
    add(2, 5, 1, 4, INK);
    add(1, 7, 2, 2, "#3f817a");
    add(2, 10, 3, 1, INK);
    add(4, 10, 1, 1, INK);
    add(4, 3, 6, 1, INK);
  }

  const rects = [];
  for (const s of shapes) {
    rects.push(
      `<rect x="${s.x}" y="${s.y}" width="${s.w}" height="${s.h}" fill="${s.fill}"/>`,
    );
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" shape-rendering="crispEdges">${rects.join("")}</svg>`;
  const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  portraitCache.set(key, url);
  return url;
}

function drawHair(add, av, accent) {
  const h = av.hair;
  const hs = av.hairShade;
  switch (av.style) {
    case "part":
      add(4, 2, 8, 2, h);
      add(3, 3, 2, 3, h);
      add(11, 3, 2, 2, h);
      add(4, 4, 4, 1, h);
      add(3, 4, 1, 2, hs);
      add(11, 3, 1, 1, hs);
      break;
    case "bob":
      add(4, 2, 8, 2, h);
      add(3, 3, 2, 7, h);
      add(11, 3, 2, 7, h);
      add(4, 4, 8, 1, h);
      add(3, 8, 2, 2, hs);
      add(11, 8, 2, 2, hs);
      add(4, 3, 5, 1, hs);
      break;
    case "bun":
      add(4, 3, 8, 2, h);
      add(3, 4, 2, 3, h);
      add(11, 4, 2, 3, h);
      add(4, 4, 3, 1, h);
      add(7, 0, 4, 3, h);
      add(8, 1, 2, 1, hs);
      add(4, 3, 5, 1, hs);
      break;
    case "curly":
      add(3, 2, 10, 2, h);
      add(2, 2, 2, 3, h);
      add(12, 2, 2, 3, h);
      add(2, 4, 2, 3, h);
      add(12, 4, 2, 3, h);
      add(4, 3, 2, 1, hs);
      add(8, 2, 2, 1, hs);
      add(11, 4, 1, 2, hs);
      add(4, 4, 2, 1, h);
      break;
    case "long":
      add(4, 2, 8, 2, h);
      add(3, 3, 2, 9, h);
      add(11, 3, 2, 9, h);
      add(4, 4, 3, 1, h);
      add(9, 4, 3, 1, h);
      add(3, 9, 2, 3, hs);
      add(11, 9, 2, 3, hs);
      add(4, 3, 4, 1, hs);
      break;
    case "beard":
      add(4, 3, 8, 1, h);
      add(3, 4, 1, 2, h);
      add(12, 4, 1, 2, h);
      add(4, 10, 8, 2, h);
      add(4, 9, 1, 2, h);
      add(11, 9, 1, 2, h);
      add(4, 11, 8, 1, hs);
      add(7, 10, 2, 1, "#8b3b3a");
      break;
    case "cap":
      add(4, 1, 8, 2, accent);
      add(3, 3, 10, 1, accent);
      add(3, 4, 11, 1, hs);
      add(4, 1, 3, 1, "rgba(255,255,255,.25)");
      add(3, 4, 2, 2, h);
      add(11, 4, 2, 2, h);
      break;
    case "beanie":
      add(4, 1, 8, 2, accent);
      add(3, 3, 10, 2, accent);
      add(4, 4, 8, 2, hs);
      add(4, 2, 2, 1, "rgba(255,255,255,.24)");
      add(3, 5, 2, 2, h);
      add(11, 5, 2, 2, h);
      add(7, 0, 2, 1, hs);
      break;
    default:
      break;
  }
}
