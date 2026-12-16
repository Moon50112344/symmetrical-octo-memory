/**
 * Pure key-mapping, PC virtual keyboard layout, and mouse coordinate helpers
 * for noVNC text typing, right-click, and virtual keyboard handling.
 * Shared between /public/novnc.html and unit tests.
 */

export const VNC_KEYSYMS = Object.freeze({
  BackSpace: 0xff08,
  Tab: 0xff09,
  Return: 0xff0d,
  Escape: 0xff1b,
  Delete: 0xffff,
  Space: 0x0020,
  Home: 0xff50,
  Left: 0xff51,
  Up: 0xff52,
  Right: 0xff53,
  Down: 0xff54,
  PageUp: 0xff55,
  PageDown: 0xff56,
  End: 0xff57,
  Print: 0xff61,
  Insert: 0xff63,
  F1: 0xffbe,
  F2: 0xffbf,
  F3: 0xffc0,
  F4: 0xffc1,
  F5: 0xffc2,
  F6: 0xffc3,
  F7: 0xffc4,
  F8: 0xffc5,
  F9: 0xffc6,
  F10: 0xffc7,
  F11: 0xffc8,
  F12: 0xffc9,
  Shift_L: 0xffe1,
  Control_L: 0xffe3,
  Caps_Lock: 0xffe5,
  Alt_L: 0xffe9,
  Super_L: 0xffeb,
});

/**
 * Full PC/Laptop On-Screen Keyboard layout (F1-F12, numbers, QWERTY, Delete/Backspace, Enter, Modifiers, Arrows).
 */
export const PC_KEYBOARD_ROWS = Object.freeze([
  [
    { id: 'esc', label: 'Esc', keysym: VNC_KEYSYMS.Escape, code: 'Escape', qmp: 'esc', kind: 'fn' },
    { id: 'f1', label: 'F1', keysym: VNC_KEYSYMS.F1, code: 'F1', qmp: 'f1', kind: 'fn' },
    { id: 'f2', label: 'F2', keysym: VNC_KEYSYMS.F2, code: 'F2', qmp: 'f2', kind: 'fn' },
    { id: 'f3', label: 'F3', keysym: VNC_KEYSYMS.F3, code: 'F3', qmp: 'f3', kind: 'fn' },
    { id: 'f4', label: 'F4', keysym: VNC_KEYSYMS.F4, code: 'F4', qmp: 'f4', kind: 'fn' },
    { id: 'f5', label: 'F5', keysym: VNC_KEYSYMS.F5, code: 'F5', qmp: 'f5', kind: 'fn' },
    { id: 'f6', label: 'F6', keysym: VNC_KEYSYMS.F6, code: 'F6', qmp: 'f6', kind: 'fn' },
    { id: 'f7', label: 'F7', keysym: VNC_KEYSYMS.F7, code: 'F7', qmp: 'f7', kind: 'fn' },
    { id: 'f8', label: 'F8', keysym: VNC_KEYSYMS.F8, code: 'F8', qmp: 'f8', kind: 'fn' },
    { id: 'f9', label: 'F9', keysym: VNC_KEYSYMS.F9, code: 'F9', qmp: 'f9', kind: 'fn' },
    { id: 'f10', label: 'F10', keysym: VNC_KEYSYMS.F10, code: 'F10', qmp: 'f10', kind: 'fn' },
    { id: 'f11', label: 'F11', keysym: VNC_KEYSYMS.F11, code: 'F11', qmp: 'f11', kind: 'fn' },
    { id: 'f12', label: 'F12', keysym: VNC_KEYSYMS.F12, code: 'F12', qmp: 'f12', kind: 'fn' },
    { id: 'ins', label: 'Ins', keysym: VNC_KEYSYMS.Insert, code: 'Insert', qmp: 'insert', kind: 'fn' },
    { id: 'del', label: 'Del', keysym: VNC_KEYSYMS.Delete, code: 'Delete', qmp: 'delete', kind: 'danger' },
  ],
  [
    { id: 'grave', label: '`', shiftLabel: '~', char: '`', shiftChar: '~', code: 'Backquote' },
    { id: '1', label: '1', shiftLabel: '!', char: '1', shiftChar: '!', code: 'Digit1' },
    { id: '2', label: '2', shiftLabel: '@', char: '2', shiftChar: '@', code: 'Digit2' },
    { id: '3', label: '3', shiftLabel: '#', char: '3', shiftChar: '#', code: 'Digit3' },
    { id: '4', label: '4', shiftLabel: '$', char: '4', shiftChar: '$', code: 'Digit4' },
    { id: '5', label: '5', shiftLabel: '%', char: '5', shiftChar: '%', code: 'Digit5' },
    { id: '6', label: '6', shiftLabel: '^', char: '6', shiftChar: '^', code: 'Digit6' },
    { id: '7', label: '7', shiftLabel: '&', char: '7', shiftChar: '&', code: 'Digit7' },
    { id: '8', label: '8', shiftLabel: '*', char: '8', shiftChar: '*', code: 'Digit8' },
    { id: '9', label: '9', shiftLabel: '(', char: '9', shiftChar: '(', code: 'Digit9' },
    { id: '0', label: '0', shiftLabel: ')', char: '0', shiftChar: ')', code: 'Digit0' },
    { id: 'minus', label: '-', shiftLabel: '_', char: '-', shiftChar: '_', code: 'Minus' },
    { id: 'equal', label: '=', shiftLabel: '+', char: '=', shiftChar: '+', code: 'Equal' },
    {
      id: 'backspace',
      label: 'Xóa',
      icon: 'backspace',
      keysym: VNC_KEYSYMS.BackSpace,
      code: 'Backspace',
      qmp: 'backspace',
      wide: 2,
      kind: 'danger',
    },
  ],
  [
    { id: 'tab', label: 'Tab', icon: 'tab', keysym: VNC_KEYSYMS.Tab, code: 'Tab', qmp: 'tab', wide: 1.5, kind: 'mod' },
    { id: 'q', label: 'q', shiftLabel: 'Q', char: 'q', shiftChar: 'Q', code: 'KeyQ', isLetter: true },
    { id: 'w', label: 'w', shiftLabel: 'W', char: 'w', shiftChar: 'W', code: 'KeyW', isLetter: true },
    { id: 'e', label: 'e', shiftLabel: 'E', char: 'e', shiftChar: 'E', code: 'KeyE', isLetter: true },
    { id: 'r', label: 'r', shiftLabel: 'R', char: 'r', shiftChar: 'R', code: 'KeyR', isLetter: true },
    { id: 't', label: 't', shiftLabel: 'T', char: 't', shiftChar: 'T', code: 'KeyT', isLetter: true },
    { id: 'y', label: 'y', shiftLabel: 'Y', char: 'y', shiftChar: 'Y', code: 'KeyY', isLetter: true },
    { id: 'u', label: 'u', shiftLabel: 'U', char: 'u', shiftChar: 'U', code: 'KeyU', isLetter: true },
    { id: 'i', label: 'i', shiftLabel: 'I', char: 'i', shiftChar: 'I', code: 'KeyI', isLetter: true },
    { id: 'o', label: 'o', shiftLabel: 'O', char: 'o', shiftChar: 'O', code: 'KeyO', isLetter: true },
    { id: 'p', label: 'p', shiftLabel: 'P', char: 'p', shiftChar: 'P', code: 'KeyP', isLetter: true },
    { id: 'lbracket', label: '[', shiftLabel: '{', char: '[', shiftChar: '{', code: 'BracketLeft' },
    { id: 'rbracket', label: ']', shiftLabel: '}', char: ']', shiftChar: '}', code: 'BracketRight' },
    { id: 'backslash', label: '\\', shiftLabel: '|', char: '\\', shiftChar: '|', code: 'Backslash', wide: 1.5 },
  ],
  [
    { id: 'caps', label: 'Caps', modToggle: 'caps', keysym: VNC_KEYSYMS.Caps_Lock, code: 'CapsLock', wide: 1.75, kind: 'mod' },
    { id: 'a', label: 'a', shiftLabel: 'A', char: 'a', shiftChar: 'A', code: 'KeyA', isLetter: true },
    { id: 's', label: 's', shiftLabel: 'S', char: 's', shiftChar: 'S', code: 'KeyS', isLetter: true },
    { id: 'd', label: 'd', shiftLabel: 'D', char: 'd', shiftChar: 'D', code: 'KeyD', isLetter: true },
    { id: 'f', label: 'f', shiftLabel: 'F', char: 'f', shiftChar: 'F', code: 'KeyF', isLetter: true },
    { id: 'g', label: 'g', shiftLabel: 'G', char: 'g', shiftChar: 'G', code: 'KeyG', isLetter: true },
    { id: 'h', label: 'h', shiftLabel: 'H', char: 'h', shiftChar: 'H', code: 'KeyH', isLetter: true },
    { id: 'j', label: 'j', shiftLabel: 'J', char: 'j', shiftChar: 'J', code: 'KeyJ', isLetter: true },
    { id: 'k', label: 'k', shiftLabel: 'K', char: 'k', shiftChar: 'K', code: 'KeyK', isLetter: true },
    { id: 'l', label: 'l', shiftLabel: 'L', char: 'l', shiftChar: 'L', code: 'KeyL', isLetter: true },
    { id: 'semicolon', label: ';', shiftLabel: ':', char: ';', shiftChar: ':', code: 'Semicolon' },
    { id: 'quote', label: "'", shiftLabel: '"', char: "'", shiftChar: '"', code: 'Quote' },
    {
      id: 'enter',
      label: 'Enter',
      icon: 'enter',
      keysym: VNC_KEYSYMS.Return,
      code: 'Enter',
      qmp: 'ret',
      wide: 2.25,
      kind: 'primary',
    },
  ],
  [
    { id: 'shift', label: 'Shift', icon: 'shift', modToggle: 'shift', keysym: VNC_KEYSYMS.Shift_L, code: 'ShiftLeft', wide: 2.2, kind: 'mod' },
    { id: 'z', label: 'z', shiftLabel: 'Z', char: 'z', shiftChar: 'Z', code: 'KeyZ', isLetter: true },
    { id: 'x', label: 'x', shiftLabel: 'X', char: 'x', shiftChar: 'X', code: 'KeyX', isLetter: true },
    { id: 'c', label: 'c', shiftLabel: 'C', char: 'c', shiftChar: 'C', code: 'KeyC', isLetter: true },
    { id: 'v', label: 'v', shiftLabel: 'V', char: 'v', shiftChar: 'V', code: 'KeyV', isLetter: true },
    { id: 'b', label: 'b', shiftLabel: 'B', char: 'b', shiftChar: 'B', code: 'KeyB', isLetter: true },
    { id: 'n', label: 'n', shiftLabel: 'N', char: 'n', shiftChar: 'N', code: 'KeyN', isLetter: true },
    { id: 'm', label: 'm', shiftLabel: 'M', char: 'm', shiftChar: 'M', code: 'KeyM', isLetter: true },
    { id: 'comma', label: ',', shiftLabel: '<', char: ',', shiftChar: '<', code: 'Comma' },
    { id: 'period', label: '.', shiftLabel: '>', char: '.', shiftChar: '>', code: 'Period' },
    { id: 'slash', label: '/', shiftLabel: '?', char: '/', shiftChar: '?', code: 'Slash' },
    { id: 'up', label: 'Up', icon: 'arrow-up', ariaLabel: 'Up Arrow', keysym: VNC_KEYSYMS.Up, code: 'ArrowUp', qmp: 'up', kind: 'nav' },
    { id: 'home', label: 'Home', keysym: VNC_KEYSYMS.Home, code: 'Home', qmp: 'home', kind: 'nav' },
  ],
  [
    { id: 'ctrl', label: 'Ctrl', modToggle: 'ctrl', keysym: VNC_KEYSYMS.Control_L, code: 'ControlLeft', wide: 1.4, kind: 'mod' },
    { id: 'win', label: 'Win', icon: 'win', modToggle: 'win', keysym: VNC_KEYSYMS.Super_L, code: 'MetaLeft', qmp: 'meta_l', wide: 1.25, kind: 'mod' },
    { id: 'alt', label: 'Alt', modToggle: 'alt', keysym: VNC_KEYSYMS.Alt_L, code: 'AltLeft', wide: 1.2, kind: 'mod' },
    { id: 'space', label: 'Space', char: ' ', keysym: VNC_KEYSYMS.Space, code: 'Space', qmp: 'spc', wide: 4.5 },
    { id: 'end', label: 'End', keysym: VNC_KEYSYMS.End, code: 'End', qmp: 'end', kind: 'nav' },
    { id: 'left', label: 'Left', icon: 'arrow-left', ariaLabel: 'Left Arrow', keysym: VNC_KEYSYMS.Left, code: 'ArrowLeft', qmp: 'left', kind: 'nav' },
    { id: 'down', label: 'Down', icon: 'arrow-down', ariaLabel: 'Down Arrow', keysym: VNC_KEYSYMS.Down, code: 'ArrowDown', qmp: 'down', kind: 'nav' },
    { id: 'right', label: 'Right', icon: 'arrow-right', ariaLabel: 'Right Arrow', keysym: VNC_KEYSYMS.Right, code: 'ArrowRight', qmp: 'right', kind: 'nav' },
  ],
]);

/**
 * Normalize CRLF/CR line endings into LF (\n).
 * @param {string} text
 * @returns {string}
 */
export function normalizeTextForVnc(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n');
}

/**
 * Convert a single Unicode character into an X11/RFB keysym specification.
 * @param {string} ch
 * @returns {{ keysym: number, code: string | null } | null}
 */
export function charToVncKeySpec(ch) {
  if (!ch) return null;
  if (ch === '\n') {
    return { keysym: VNC_KEYSYMS.Return, code: 'Enter' };
  }
  if (ch === '\t') {
    return { keysym: VNC_KEYSYMS.Tab, code: 'Tab' };
  }
  if (ch === '\b') {
    return { keysym: VNC_KEYSYMS.BackSpace, code: 'Backspace' };
  }

  const cp = ch.codePointAt(0);
  if (cp === undefined) return null;

  if (cp === 0x20) {
    return { keysym: VNC_KEYSYMS.Space, code: 'Space' };
  }
  if (cp >= 0x21 && cp <= 0x7e) {
    return { keysym: cp, code: null };
  }
  if (cp >= 0xa0 && cp <= 0xff) {
    return { keysym: cp, code: null };
  }
  if (cp >= 0x100) {
    return { keysym: 0x01000000 | cp, code: null };
  }
  return null;
}

/**
 * Convert arbitrary multi-line text into an ordered RFB key sequence.
 * Optionally appends an Enter (XK_Return) key at the end.
 * @param {string} text
 * @param {boolean} [appendEnter=false]
 * @returns {Array<{ keysym: number, code: string | null }>}
 */
export function buildKeySequenceForText(text, appendEnter = false) {
  const normalized = normalizeTextForVnc(text);
  const seq = [];
  for (const ch of normalized) {
    const spec = charToVncKeySpec(ch);
    if (spec) {
      seq.push(spec);
    }
  }
  if (appendEnter) {
    seq.push({ keysym: VNC_KEYSYMS.Return, code: 'Enter' });
  }
  return seq;
}

/**
 * Determine whether pressing Enter inside the Send Text box should submit
 * immediately to the VM (sending text + Enter) rather than inserting a newline.
 * @param {{ key?: string, shiftKey?: boolean, ctrlKey?: boolean, metaKey?: boolean, isComposing?: boolean }} event
 * @param {boolean} quickEnterMode
 * @returns {boolean}
 */
export function shouldSubmitOnEnter(event, quickEnterMode) {
  if (!event || event.key !== 'Enter') return false;
  if (event.isComposing) return false;
  if (event.ctrlKey || event.metaKey) return true;
  if (quickEnterMode && !event.shiftKey) return true;
  return false;
}

/**
 * Resolve a PC virtual keyboard key press given active modifier toggles (shift, caps, ctrl, alt, win).
 * Tapping Win arms sticky win mode so Win+R sends Super_L+r; tapping Win a second time sends standalone Super_L.
 * @param {object} keyDef
 * @param {{ shift?: boolean, caps?: boolean, ctrl?: boolean, alt?: boolean, win?: boolean }} mods
 */
export function resolveVirtualKeyDispatch(keyDef, mods = {}) {
  if (!keyDef) return null;
  if (keyDef.modToggle === 'win' && mods.win) {
    return {
      type: 'key',
      seq: [[VNC_KEYSYMS.Super_L, 'MetaLeft']],
      qmpKeys: ['meta_l'],
      clearOneShotMods: true,
    };
  }
  if (keyDef.modToggle) {
    return { type: 'toggle', modifier: keyDef.modToggle };
  }

  const shift = Boolean(mods.shift);
  const caps = Boolean(mods.caps);
  const ctrl = Boolean(mods.ctrl);
  const alt = Boolean(mods.alt);
  const win = Boolean(mods.win);

  const modifiers = [];
  if (ctrl) modifiers.push([VNC_KEYSYMS.Control_L, 'ControlLeft']);
  if (alt) modifiers.push([VNC_KEYSYMS.Alt_L, 'AltLeft']);
  if (win) modifiers.push([VNC_KEYSYMS.Super_L, 'MetaLeft']);

  let keysym = keyDef.keysym;
  const code = keyDef.code || null;

  if (keyDef.char !== undefined) {
    const useUpper = keyDef.isLetter ? shift !== caps : shift;
    const ch = useUpper && keyDef.shiftChar ? keyDef.shiftChar : keyDef.char;
    const spec = charToVncKeySpec(ch);
    keysym = spec ? spec.keysym : keyDef.char.codePointAt(0);
    // When ctrl/alt/win are held, also include Shift if user explicitly toggled Shift (e.g., Ctrl+Shift+...)
    if (shift && (ctrl || alt || win)) {
      modifiers.push([VNC_KEYSYMS.Shift_L, 'ShiftLeft']);
    }
  } else if (shift) {
    modifiers.push([VNC_KEYSYMS.Shift_L, 'ShiftLeft']);
  }

  const seq = [...modifiers, [keysym, code]];
  const qmpKeys = [];
  if (ctrl) qmpKeys.push('ctrl');
  if (alt) qmpKeys.push('alt');
  if (win) qmpKeys.push('meta_l');
  if (shift) qmpKeys.push('shift');
  qmpKeys.push(keyDef.qmp || keyDef.char || keyDef.id);

  return {
    type: 'key',
    seq,
    qmpKeys,
    clearOneShotMods: shift || ctrl || alt || win,
  };
}

/**
 * Map client viewport coordinates onto bounded canvas element coordinates.
 * @param {number} clientX
 * @param {number} clientY
 * @param {{ left: number, top: number, right: number, bottom: number, width: number, height: number }} bounds
 */
export function computeClientToElement(clientX, clientY, bounds) {
  const x =
    clientX < bounds.left
      ? 0
      : clientX >= bounds.right
        ? Math.max(0, bounds.width - 1)
        : clientX - bounds.left;
  const y =
    clientY < bounds.top
      ? 0
      : clientY >= bounds.bottom
        ? Math.max(0, bounds.height - 1)
        : clientY - bounds.top;
  return { x, y };
}

/**
 * Clamp and normalize display transmission settings (RFB vs MJPEG Stream vs JPG Snapshot).
 * @param {object} prefs
 */
export function normalizeDisplayPrefs(prefs = {}) {
  const mode = prefs.mode === 'stream' || prefs.mode === 'jpg' ? prefs.mode : 'rfb';
  const streamFps = Math.max(2, Math.min(24, Math.round(Number(prefs.streamFps) || 12)));
  const jpgFps = Math.max(1, Math.min(12, Math.round(Number(prefs.jpgFps) || 4)));
  const jpgQuality = Math.max(25, Math.min(95, Math.round(Number(prefs.jpgQuality) || 70)));
  const maxWidthRaw = Number(prefs.maxWidth);
  const maxWidth =
    maxWidthRaw === 720 || maxWidthRaw === 960 || maxWidthRaw === 1280 ? maxWidthRaw : 0;
  return { mode, streamFps, jpgFps, jpgQuality, maxWidth };
}

/**
 * Always default initial display transport to 'rfb' (noVNC RFB) on page open
 * unless explicitly requested via URL query parameter (?mode=stream or ?mode=jpg).
 */
export function resolveInitialDisplayPrefs(savedPrefs = {}, queryMode = '') {
  const normalized = normalizeDisplayPrefs(savedPrefs);
  const explicitMode = queryMode === 'stream' || queryMode === 'jpg' ? queryMode : 'rfb';
  return { ...normalized, mode: explicitMode };
}

/**
 * Compute clamped normalized pointer coordinates [0..1] on an image or canvas bounds rectangle.
 */
export function computeNormalizedPointerCoords(clientX, clientY, bounds) {
  const w = Math.max(1, Number(bounds?.width) || 1);
  const h = Math.max(1, Number(bounds?.height) || 1);
  const left = Number(bounds?.left) || 0;
  const top = Number(bounds?.top) || 0;
  return {
    normX: Math.max(0, Math.min(1, (clientX - left) / w)),
    normY: Math.max(0, Math.min(1, (clientY - top) / h)),
  };
}

