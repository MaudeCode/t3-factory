// Pixel art for the factory views. A fixed seed keeps the skyline
// stationary when the queue changes or a fold changes the available width.
import { html, useLayoutEffect, useRef } from "../lib/h.js";
import { appearance, theme } from "../lib/theme.js";

export function Skyline({ scene = "Now" }) {
  const canvas = useRef();
  const mode = appearance();
  const palette = theme.value;
  useLayoutEffect(() => {
    const media = matchMedia("(prefers-color-scheme: light)");
    const paint = () => draw(canvas.current, scene, appearance() === "light");
    paint();
    media.addEventListener("change", paint);
    return () => media.removeEventListener("change", paint);
  }, [scene, mode, palette]);
  return html`<canvas class="skyline" width="340" height="78" ref=${canvas} aria-hidden="true" />`;
}

function draw(canvas, scene, light) {
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, 340, 78);
  let seed = 384;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;

  const [dark, back, shade, mid, rim, lit, glow, sky] = light
    ? ["#272a44", "#dadeeb", "#9ba2c2", "#687099", "#414978", "#dbe0ff", "#737ed8", "#b1b7d9"]
    : ["#0e0f18", "#181b2a", "#292d46", "#454c72", "#787fa8", "#c9ceff", "#8b93ff", "#383e60"];
  const rect = (x, y, w, h, c) => {
    ctx.fillStyle = c;
    ctx.fillRect(Math.round(x), Math.round(y), w, h);
  };
  const dot = (x, y, c) => rect(x, y, 1, 1, c);
  function line(x, y, X, Y, c) {
    const n = Math.max(Math.abs(x - X), Math.abs(y - Y));
    for (let i = 0; i <= n; i++) dot(x + ((X - x) * i) / n, y + ((Y - y) * i) / n, c);
  }
  for (let i = 0; i < 105; i++) dot(rand() * 340, rand() * 66, rand() < 0.84 ? sky : rim);
  for (const [x, y] of [
    [74, 36],
    [132, 20],
    [193, 12],
    [301, 26],
    [262, 34],
  ]) {
    rect(x - 1, y, 3, 1, rim);
    rect(x, y - 1, 1, 3, rim);
    dot(x, y, lit);
  }
  for (let y = -9; y <= 9; y++)
    for (let x = -9; x <= 9; x++) if (x * x + y * y < 83 && (x - 4) ** 2 + (y + 3) ** 2 > 77) dot(280 + x, 16 + y, lit);
  for (let x = 0; x < 340;) {
    let w = 4 + Math.floor(rand() * 11),
      h = Math.round(6 + rand() * 21 + 12 * Math.sin(x / 22) ** 2);
    rect(x, 78 - h, w, h, back);
    rect(x + 1, 75 - h, 2, 3, back);
    for (let i = 1; i < w - 1; i += 3) for (let j = 2; j < h; j += 4) if (rand() < 0.26) rect(x + i, 78 - h + j, 1, 2, mid);
    x += w + 1;
  }
  function pylon(x, y, h) {
    for (let i = 0; i < h; i += 7) {
      const w = 2 + Math.floor(i / 14);
      line(x - w, y + i, x - w - 1, y + i + 7, mid);
      line(x + w, y + i, x + w + 1, y + i + 7, mid);
      line(x - w, y + i, x + w, y + i + 7, mid);
      line(x + w, y + i, x - w, y + i + 7, mid);
    }
    rect(x - 8, y + 4, 17, 1, mid);
    rect(x - 6, y, 13, 1, rim);
    rect(x, y - 4, 1, 4, mid);
    dot(x, y - 5, lit);
  }
  function wire(x, y, X, Y, drop, c = mid) {
    for (let i = x; i <= X; i++) {
      const t = (i - x) / (X - x);
      dot(i, y + (Y - y) * t + 4 * drop * t * (1 - t), c);
    }
  }
  pylon(75, 41, 39);
  pylon(121, 30, 50);
  pylon(310, 39, 40);
  for (let d of [0, 4]) {
    wire(0, 34 + d, 69, 41 + d, 10);
    wire(69, 41 + d, 115, 30 + d, 10);
    wire(81, 41 + d, 127, 30 + d, 10);
    wire(127, 30 + d, 192, 34 + d, 15);
    wire(256, 37 + d, 304, 39 + d, 12);
    wire(316, 39 + d, 340, 30 + d, 6);
  }
  function chimney(x, y, w) {
    rect(x, y, w, 58, shade);
    rect(x, y, 2, 58, mid);
    rect(x + w - 2, y, 2, 58, dark);
    for (let i = 0; i < 30; i += 9) {
      rect(x - 1, y + i, w + 2, 2, mid);
      rect(x - 1, y + i, w + 2, 1, rim);
    }
    rect(x + 1, y + 3, w - 4, 1, glow);
    dot(x, y - 2, lit);
  }
  function smoke(x, y) {
    for (let i = 0; i < 33; i++) {
      let h = Math.round(1 + rand() * 4),
        w = Math.round(3 + rand() * 6);
      rect(x - i * 0.95 + rand() * 5, y - i * 0.46 + rand() * 3, w, h, i < 7 ? mid : i < 18 ? shade : back);
    }
  }
  function building(x, y, w, h, c = shade) {
    rect(x, y, w, h, c);
    rect(x, y, w, 1, rim);
    rect(x + 1, y + 1, w - 2, 2, dark);
    rect(x + w - 3, y + 2, 3, h - 2, dark);
    rect(x, y + 3, 1, h - 3, mid);
    for (let j = 5; j < h - 3; j += 7) {
      rect(x + 3, y + j, w - 7, 4, dark);
      for (let i = 4; i < w - 6; i += 4) rect(x + i, y + j + 1, 2, 2, rand() < 0.55 ? (rand() < 0.7 ? glow : lit) : mid);
    }
  }
  building(43, 67, 47, 11);
  building(89, 58, 25, 20);
  building(289, 61, 39, 17);
  // Landmarks identify each part of the factory without adding another label.
  if (scene === "Sources" || scene === "Controls") {
    // A radio relay and its feeder lines.
    for (const [x, y] of [[152, 32], [216, 13], [259, 35]]) {
      pylon(x, y, 73 - y);
      for (const r of [5, 9, 13]) {
        for (let i = -r; i <= r; i++) {
          const dx = Math.cos(i / r) * r, dy = Math.sin(i / r) * r;
          dot(x + dx, y - 4 + dy, r === 5 ? lit : rim);
          dot(x - dx, y - 4 + dy, r === 5 ? lit : rim);
        }
      }
      building(x - 17, 57, 34, 20);
    }
    building(170, 62, 49, 15, mid);
  } else if (scene === "Storage") {
    // A gantry crane and stacks of shipping containers.
    for (const x of [157, 244]) {
      rect(x, 21, 4, 54, mid);
      rect(x, 21, 1, 54, glow);
    }
    for (const y of [19, 25]) rect(130, y, 148, 1, rim);
    for (let x = 131; x < 273; x += 12) {
      line(x, 25, x + 6, 19, mid);
      line(x + 6, 19, x + 12, 25, mid);
    }
    const container = (x, y, color) => {
      rect(x, y, 26, 11, color);
      rect(x, y, 26, 1, rim);
      for (let j = 2; j < 25; j += 3) rect(x + j, y + 2, 1, 8, shade);
    };
    for (let i = 0; i < 6; i++) {
      for (let j = 0; j < [2, 1, 1, 2, 3, 2][i]; j++) container(115 + i * 28, 63 - j * 12, j === 1 ? rim : mid);
    }
    for (const x of [178, 198]) rect(x, 25, 1, 16, rim);
    container(175, 41, glow);
  } else if (scene === "Settings" || scene === "Log") {
    // A control room with signals, or a bank of archive towers.
    for (const [x, y, w] of [[110, 53, 35], [148, 43, 36], [186, 24, 55], [242, 45, 32], [275, 54, 31]]) {
      building(x, y, w, 76 - y, shade);
      if (scene === "Settings") {
        rect(x + 3, y - 4, w - 6, 3, mid);
        rect(x + 6, y - 3, 6, 1, lit);
        line(x + 7, y - 5, x + 7, y - 15, rim);
        dot(x + 7, y - 16, lit);
      } else {
        for (let j = y + 6; j < 70; j += 7) rect(x + 5, j, Math.round(rand() * (w - 14)), 1, glow);
      }
    }
  } else if (scene === "Runs" || scene === "Start a run") {
    for (const [x, y] of [[137, 42], [197, 26], [251, 37]]) {
      chimney(x, y, 10);
      smoke(x, y - 6);
      building(x - 13, 58, 41, 20);
    }
    // Elevated conveyor with illuminated loads.
    for (let x = 83; x < 293; x++) {
      const y = 66 - Math.floor((x - 83) / 9);
      rect(x, y, 1, 5, x % 5 ? mid : dark);
      if (x % 22 === 0) rect(x, y + 5, 2, 72 - y, shade);
      if (x % 23 < 11) rect(x, y - 8, 1, 7, x % 23 < 2 ? lit : glow);
    }
  } else {
    smoke(213, 20);
    smoke(237, 13);
    chimney(213, 26, 9);
    chimney(237, 20, 11);
    chimney(254, 32, 6);
    building(208, 43, 65, 35);
    building(225, 38, 23, 40, mid);
    for (let i = 0; i < 3; i++) {
      let x = 135 + i * 26;
      for (let j = 0; j < 26; j++) {
        let y = 42 + Math.floor(j * 0.53);
        rect(x + j, y, 1, 78 - y, shade);
        dot(x + j, y, rim);
        dot(x + j, y + 1, mid);
        if (j < 17) rect(x + j, y + 3, 1, Math.max(0, 10 - Math.floor(j * 0.55)), j % 4 ? glow : dark);
      }
    }
    building(135, 56, 78, 22);
    for (let i = 0; i < 4; i++) {
      let x = 254 + i * 10;
      rect(x, 53, 8, 21, mid);
      rect(x + 1, 51, 6, 2, rim);
      rect(x + 1, 54, 1, 18, rim);
      rect(x + 5, 53, 3, 20, shade);
      rect(x, 57, 8, 1, dark);
    }
    for (let i = 0; i < 3; i++) {
      let y = 66 + i * 4;
      rect(103, y, 40, 2, dark);
      rect(104, y, 38, 1, mid);
      rect(105, y - 5, 1, 5, mid);
    }
  }
  rect(0, 75, 340, 3, dark);
  rect(13, 74, 319, 1, mid);
  for (let i = 0; i < 112; i++) rect(rand() * 340, 73 + rand() * 4, rand() < 0.3 ? 3 : 1, 1, rand() < 0.2 ? glow : shade);
  for (let x of [100, 128, 220, 285, 315]) {
    rect(x, 63, 1, 12, dark);
    rect(x - 1, 62, 3, 1, lit);
    rect(x - 2, 63, 5, 1, glow);
  }
  if (scene === "Queue") {
    // Freight siding beneath the same skyline.
    rect(66, 74, 247, 1, rim);
    rect(66, 76, 247, 1, shade);
    for (let x = 69; x < 311; x += 5) rect(x, 75, 2, 2, mid);
    for (let x = 103; x <= 208; x += 35) {
      rect(x, 60, 33, 12, dark);
      rect(x + 1, 61, 31, 10, mid);
      rect(x + 1, 61, 31, 1, rim);
      for (let i = 3; i < 31; i += 3) rect(x + i, 63, 1, 7, shade);
      rect(x + 4, 64, 7, 3, glow);
      rect(x + 5, 65, 4, 1, dark);
    }
    rect(243, 59, 16, 13, dark);
    rect(244, 60, 15, 10, glow);
    rect(242, 58, 18, 2, lit);
    rect(246, 61, 5, 4, shade);
    rect(253, 61, 5, 4, dark);
    rect(258, 65, 6, 6, glow);
    rect(263, 66, 2, 2, lit);
    rect(101, 71, 164, 2, dark);
    for (let x = 105; x < 264; x += 7) rect(x, 72, 4, 2, mid);
  }
}
