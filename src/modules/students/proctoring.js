// Proctoring strikes, shared by interview sessions and test attempts.
// Severity is assigned on the server from the event kind. Only warnings count
// toward the three-strike end; information events are recorded for the report
// but never end a session or an attempt.
export const PROCTORING_SEVERITY = {
  "tab-hidden": "warning",
  "focus-lost": "warning",
  "fullscreen-exit": "warning",
  "screen-stopped": "warning",
  "camera-stopped": "warning",
  "mic-stopped": "warning",
  clipboard: "warning",
  "context-menu": "warning",
  "drag-drop": "warning",
  "navigation-attempt": "warning",
  "restricted-window": "warning",
  "picture-in-picture": "warning",
  inactive: "info",
  "extended-display": "warning",
};
// Test attempts report a sustained loss of window focus as "window-blur";
// interviews call the same thing "focus-lost".
const SAME_AS = { "window-blur": "focus-lost" };
export const STRIKE_LIMIT = 3;
export const proctoringSeverity = (kind) =>
  PROCTORING_SEVERITY[SAME_AS[kind] || kind] || "info";
// Interview events store this severity; test events store their own display
// severity (high/medium/low), so those are classified from their kind.
const strikeSeverity = (event) =>
  event.severity === "warning" || event.severity === "info"
    ? event.severity
    : proctoringSeverity(event.kind);
export const strikes = (events = []) =>
  events.filter((event) => strikeSeverity(event) === "warning").length;
