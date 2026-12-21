// deviceInput.js
// Shared device-capability detection used to decide when to show on-screen
// controls, and which viewport defaults suit the device.

/**
 * True when the device is worth showing touch controls on.
 *
 * A coarse *primary* pointer settles it: phone or tablet. Otherwise fall back
 * to touch points, but only when no fine pointer exists anywhere — a
 * touchscreen laptop reports `maxTouchPoints > 0` while the player drives a
 * trackpad, and should not get a thumb stick over the game.
 */
export function isTouchCapable() {
  if (typeof window === "undefined") return false;
  const canMatch = typeof window.matchMedia === "function";
  if (canMatch && window.matchMedia("(pointer: coarse)").matches) return true;
  const touchPoints = typeof navigator !== "undefined" ? Number(navigator.maxTouchPoints) : 0;
  if (!(touchPoints > 0)) return false;
  return canMatch ? !window.matchMedia("(any-pointer: fine)").matches : true;
}

/**
 * Whether this session runs in touch mode — on-screen controls, tap-to-start,
 * tap-outside-to-leave-a-menu. `?touch=1` forces on, `?touch=0` forces off.
 *
 * Lives here, not next to the controls, so menu/UI code can ask the same
 * question without importing gameplay input.
 */
export function touchControlsRequested() {
  if (typeof window === "undefined") return false;
  try {
    const forced = new URLSearchParams(window.location.search).get("touch");
    if (forced === "1" || forced === "true") return true;
    if (forced === "0" || forced === "false") return false;
  } catch {
    // Malformed query string — fall through to autodetect.
  }
  return isTouchCapable();
}
