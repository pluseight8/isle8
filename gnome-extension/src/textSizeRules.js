// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 zickrian

// How large GNOME's Text Size makes the island (#92), kept apart so tests run it anywhere (tests/).

/** Room left clear each side of the open island at its widest, and the share of a display's height it may take. */
const SIDE_ROOM = 16;
const HEIGHT_SHARE = 0.75;

/** GNOME's Text Size, limited by the actual width and height available on each display. */
export function textZoom(text, displays, {widest, tallest}) {
    const fits = Math.min(...displays.map(([width, height]) =>
        Math.min(Math.max(1, width - 2 * SIDE_ROOM) / widest, height * HEIGHT_SHARE / tallest)));
    const zoom = Math.min(text > 0 ? text : 1, fits);
    return Math.round(zoom * 100) / 100;
}

/** `css` with every px length outside its comments `zoom` times as large, to the hundredth of a pixel. */
export function zoomedStylesheet(css, zoom) {
    return css.split(/(\/\*[\s\S]*?\*\/)/).map((part, i) => i % 2 ? part
        : part.replace(/(^|[^\w.#-])(-?\d*\.?\d+)px\b/g, (_, lead, n) => `${lead}${+(n * zoom).toFixed(2)}px`)).join('');
}
