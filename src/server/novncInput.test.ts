import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  VNC_KEYSYMS,
  PC_KEYBOARD_ROWS,
  normalizeTextForVnc,
  charToVncKeySpec,
  buildKeySequenceForText,
  shouldSubmitOnEnter,
  resolveVirtualKeyDispatch,
  computeClientToElement,
  normalizeDisplayPrefs,
  resolveInitialDisplayPrefs,
  computeNormalizedPointerCoords,
} from '../../public/vendor/novnc/novncInput.js';

describe('noVNC Text & Enter Key Sequence Helpers', () => {
  it('normalizes CRLF and CR line breaks into LF newlines', () => {
    assert.equal(normalizeTextForVnc('a\r\nb\rc\n'), 'a\nb\nc\n');
    assert.equal(normalizeTextForVnc(''), '');
  });

  it('maps Enter, Tab, Space, ASCII, and Vietnamese Unicode to valid X11 keysyms', () => {
    assert.deepEqual(charToVncKeySpec('\n'), { keysym: VNC_KEYSYMS.Return, code: 'Enter' });
    assert.deepEqual(charToVncKeySpec('\t'), { keysym: VNC_KEYSYMS.Tab, code: 'Tab' });
    assert.deepEqual(charToVncKeySpec(' '), { keysym: VNC_KEYSYMS.Space, code: 'Space' });
    assert.deepEqual(charToVncKeySpec('A'), { keysym: 65, code: null });
    assert.deepEqual(charToVncKeySpec('ệ'), {
      keysym: 0x01000000 | 'ệ'.codePointAt(0)!,
      code: null,
    });
  });

  it('builds key sequences preserving newlines and optionally appending Enter', () => {
    const multiLine = buildKeySequenceForText('ls\npwd', false);
    assert.equal(multiLine.length, 6);
    assert.deepEqual(multiLine[2], { keysym: VNC_KEYSYMS.Return, code: 'Enter' });

    const withEnter = buildKeySequenceForText('hi', true);
    assert.equal(withEnter.length, 3);
    assert.deepEqual(withEnter[2], { keysym: VNC_KEYSYMS.Return, code: 'Enter' });

    const emptyEnterOnly = buildKeySequenceForText('', true);
    assert.deepEqual(emptyEnterOnly, [{ keysym: VNC_KEYSYMS.Return, code: 'Enter' }]);
  });

  it('submits on Enter in quickEnterMode, allows Shift+Enter newline, and ignores IME composing', () => {
    assert.equal(shouldSubmitOnEnter({ key: 'Enter', shiftKey: false }, true), true);
    assert.equal(shouldSubmitOnEnter({ key: 'Enter', shiftKey: true }, true), false);
    assert.equal(shouldSubmitOnEnter({ key: 'Enter', isComposing: true }, true), false);
    assert.equal(shouldSubmitOnEnter({ key: 'Enter', shiftKey: false }, false), false);
    assert.equal(shouldSubmitOnEnter({ key: 'Enter', ctrlKey: true }, false), true);
  });
});

describe('noVNC PC Web Virtual Keyboard & Right-Click Coordinate Mapping', () => {
  it('provides full PC layout with F1..F12, Backspace, Delete, Enter, Shift, Ctrl, Alt, Win, Space, and Arrows', () => {
    const allKeys = PC_KEYBOARD_ROWS.flat();
    const ids = new Set(allKeys.map((k) => k.id));
    for (let i = 1; i <= 12; i++) {
      assert.ok(ids.has(`f${i}`), `Missing function key F${i}`);
    }
    for (const required of [
      'esc',
      'backspace',
      'del',
      'enter',
      'tab',
      'caps',
      'shift',
      'ctrl',
      'alt',
      'win',
      'space',
      'left',
      'up',
      'down',
      'right',
    ]) {
      assert.ok(ids.has(required), `Missing required PC key ${required}`);
    }
  });

  it('resolves shifted symbols, caps-lock letters, and Ctrl+V combos cleanly', () => {
    const allKeys = PC_KEYBOARD_ROWS.flat();
    const key1 = allKeys.find((k) => k.id === '1')!;
    const keyA = allKeys.find((k) => k.id === 'a')!;
    const keyV = allKeys.find((k) => k.id === 'v')!;
    const keyF1 = allKeys.find((k) => k.id === 'f1')!;

    const shifted1 = resolveVirtualKeyDispatch(key1, { shift: true });
    assert.ok(shifted1 && shifted1.type === 'key');
    assert.equal(shifted1.seq?.[0]?.[0], '!'.codePointAt(0));
    assert.equal(shifted1.clearOneShotMods, true);

    // Caps Lock turns 'a' -> 'A', while Shift + Caps turns 'a' -> 'a'
    const capsA = resolveVirtualKeyDispatch(keyA, { caps: true });
    assert.ok(capsA && capsA.type === 'key');
    assert.equal(capsA.seq?.[0]?.[0], 'A'.codePointAt(0));
    const capsShiftA = resolveVirtualKeyDispatch(keyA, { caps: true, shift: true });
    assert.ok(capsShiftA && capsShiftA.type === 'key');
    assert.equal(capsShiftA.seq?.[0]?.[0], 'a'.codePointAt(0));

    // Ctrl + V sends Control_L + 'v'
    const ctrlV = resolveVirtualKeyDispatch(keyV, { ctrl: true });
    assert.ok(ctrlV && ctrlV.type === 'key');
    assert.deepEqual(ctrlV.seq, [
      [VNC_KEYSYMS.Control_L, 'ControlLeft'],
      ['v'.codePointAt(0), 'KeyV'],
    ]);
    assert.equal(ctrlV.clearOneShotMods, true);

    // F1 maps to 0xffbe
    const f1 = resolveVirtualKeyDispatch(keyF1, {});
    assert.deepEqual(f1?.seq, [[VNC_KEYSYMS.F1, 'F1']]);

    // Win modifier: first tap toggles win, then Win + R sends Super_L + 'r'
    const keyWin = allKeys.find((k) => k.id === 'win')!;
    const keyR = allKeys.find((k) => k.id === 'r')!;
    const winToggle = resolveVirtualKeyDispatch(keyWin, {});
    assert.deepEqual(winToggle, { type: 'toggle', modifier: 'win' });

    const winR = resolveVirtualKeyDispatch(keyR, { win: true });
    assert.ok(winR && winR.type === 'key');
    assert.deepEqual(winR.seq, [
      [VNC_KEYSYMS.Super_L, 'MetaLeft'],
      ['r'.codePointAt(0), 'KeyR'],
    ]);
    assert.deepEqual(winR.qmpKeys, ['meta_l', 'r']);
    assert.equal(winR.clearOneShotMods, true);

    // Tapping Win again when already armed triggers standalone Super_L
    const winSolo = resolveVirtualKeyDispatch(keyWin, { win: true });
    assert.deepEqual(winSolo, {
      type: 'key',
      seq: [[VNC_KEYSYMS.Super_L, 'MetaLeft']],
      qmpKeys: ['meta_l'],
      clearOneShotMods: true,
    });
  });

  it('uses structured SVG icon keys instead of emoji or Unicode arrow symbols in PC_KEYBOARD_ROWS', () => {
    const symbolRegex = /[\u2190-\u2BFF\u2600-\u27BF]/;
    for (const keyDef of PC_KEYBOARD_ROWS.flat()) {
      assert.equal(symbolRegex.test(keyDef.label), false, `Found Unicode symbol in label for ${keyDef.id}: ${keyDef.label}`);
    }
  });

  it('clamps client coordinates onto bounded canvas bounds for right-click RFB dispatch', () => {
    const bounds = { left: 100, top: 50, right: 900, bottom: 550, width: 800, height: 500 };
    assert.deepEqual(computeClientToElement(250, 150, bounds), { x: 150, y: 100 });
    assert.deepEqual(computeClientToElement(20, 10, bounds), { x: 0, y: 0 });
    assert.deepEqual(computeClientToElement(1200, 800, bounds), { x: 799, y: 499 });
  });

  it('normalizes display transmission prefs (RFB, Stream MJPEG, JPG Snapshot) and pointer coordinates', () => {
    assert.deepEqual(normalizeDisplayPrefs(), {
      mode: 'rfb',
      streamFps: 12,
      jpgFps: 4,
      jpgQuality: 70,
      maxWidth: 0,
    });
    assert.deepEqual(
      normalizeDisplayPrefs({ mode: 'stream', streamFps: 60, jpgFps: 0, jpgQuality: 10, maxWidth: 720 }),
      {
        mode: 'stream',
        streamFps: 24,
        jpgFps: 4,
        jpgQuality: 25,
        maxWidth: 720,
      }
    );
    assert.deepEqual(
      normalizeDisplayPrefs({ mode: 'jpg', jpgFps: 8, jpgQuality: 85, maxWidth: 999 }),
      {
        mode: 'jpg',
        streamFps: 12,
        jpgFps: 8,
        jpgQuality: 85,
        maxWidth: 0,
      }
    );

    const bounds = { left: 100, top: 50, width: 800, height: 400 };
    assert.deepEqual(computeNormalizedPointerCoords(500, 250, bounds), { normX: 0.5, normY: 0.5 });
    assert.deepEqual(computeNormalizedPointerCoords(10, 0, bounds), { normX: 0, normY: 0 });
    assert.deepEqual(computeNormalizedPointerCoords(1200, 900, bounds), { normX: 1, normY: 1 });

    // Even if localStorage previously saved 'stream' or 'jpg', initial mode must always default to 'rfb'
    assert.deepEqual(resolveInitialDisplayPrefs({ mode: 'stream', streamFps: 18, jpgQuality: 80 }), {
      mode: 'rfb',
      streamFps: 18,
      jpgFps: 4,
      jpgQuality: 80,
      maxWidth: 0,
    });
    assert.deepEqual(resolveInitialDisplayPrefs({ mode: 'jpg', jpgFps: 6 }, 'jpg'), {
      mode: 'jpg',
      streamFps: 12,
      jpgFps: 6,
      jpgQuality: 70,
      maxWidth: 0,
    });
  });
});

