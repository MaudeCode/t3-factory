// Single import point for the rendering runtime, so views never touch vendor paths.
import { h, render, Fragment } from "../vendor/preact.js";
import htm from "../vendor/htm.js";

export { h, render, Fragment };
export { useEffect, useLayoutEffect, useRef, useState, useMemo, useId } from "../vendor/preact-hooks.js";
export { signal, computed, effect, batch, useSignal, useComputed } from "../vendor/preact-signals.js";
// Component titles include page headings and dialog names. Only intrinsic HTML
// elements expose hover text, and only the shared tooltip should display it.
export const html = htm.bind((type, props, ...children) => {
  if (typeof type === "string" && props && "title" in props) {
    const { title, ...rest } = props;
    if (title) rest["data-tip"] = title;
    return h(type, rest, ...children);
  }
  return h(type, props, ...children);
});
