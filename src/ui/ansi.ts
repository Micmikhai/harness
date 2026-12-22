/* ==========================================================================
   TERMINAL COLOURS  (src/ui/ansi.ts)
   Tiny helpers that wrap text in ANSI colour codes when colour is wanted and
   supported, and return the text unchanged otherwise.

   Colour is turned on for interactive terminals and off for pipes or when
   NO_COLOR is set, so output stays clean in logs, tests and CI.
   ========================================================================== */

function detectColour(): boolean {
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== "") return false;
  if (process.env.FORCE_COLOR !== undefined) return process.env.FORCE_COLOR !== "0";
  return Boolean(process.stdout.isTTY);
}

let colourEnabled = detectColour();

/** Turn colours on/off explicitly (tests use this to assert plain output). */
export function setColourEnabled(enabled: boolean): void {
  colourEnabled = enabled;
}

export function coloursEnabled(): boolean {
  return colourEnabled;
}

function style(open: string, close: string): (text: string) => string {
  return (text: string) => (colourEnabled ? `\u001b[${open}m${text}\u001b[${close}m` : text);
}

export const bold = style("1", "22");
export const dim = style("2", "22");
export const italic = style("3", "23");
export const underline = style("4", "24");
export const red = style("31", "39");
export const green = style("32", "39");
export const yellow = style("33", "39");
export const blue = style("34", "39");
export const magenta = style("35", "39");
export const cyan = style("36", "39");
export const gray = style("90", "39");
export const white = style("37", "39");
