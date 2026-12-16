# Coil brand

The name, the artwork and how to use them.

<p>
  <img src="brand/logo-dark.svg" alt="Coil" height="64">
</p>

## The name

**Coil**, written with a capital C in a sentence and in lower case in the logo, the command (`coil run`) and
paths.

A coil is cable kept ready to run anywhere: coiled after one show and laid out again before the next, over and
under so it never kinks. That is what the product does with a stream. You lay out a pipeline, and it stays
untangled and running.

## The mark

A cable with three coils in it, running left to right the way a pipeline does on the canvas, ending in a green
dot: the signal, live. The coils are copper, like the wire inside the cable.

| File                                         | Use                                                                |
| -------------------------------------------- | ------------------------------------------------------------------ |
| [brand/logo-dark.svg](brand/logo-dark.svg)   | Cord and wordmark, on a dark background. The app's toolbar uses it |
| [brand/logo-light.svg](brand/logo-light.svg) | Cord and wordmark, on a light background                           |
| [brand/mark.svg](brand/mark.svg)             | The cord alone, where the name is already written nearby           |
| [brand/icon.svg](brand/icon.svg)             | The app icon: two coils on an ink tile                             |
| [brand/icon.png](brand/icon.png)             | The icon as a 512-pixel bitmap, for places that take no SVG        |

The app's own copies are generated alongside: `apps/desktop/public/` (favicon, toolbar logo, the window's icon)
and `apps/desktop/build/` (`icon.ico` and a 1024-pixel `icon.png` for the installer).

**All of them are drawn by [tools/brand.mjs](../tools/brand.mjs).** To change the artwork, change the script and
run `npm run brand`; do not edit the SVGs by hand, or the app's copies and the bitmaps will drift from them.

### Using it

- Keep clear space around the logo of at least the height of one coil loop.
- Do not recolour the cord, stretch it, add effects or set the word "coil" in a font. The wordmark is drawn as one
  line, like the cord, and a typeface will not match it.
- On a busy picture, put the logo on an ink panel rather than straight onto the picture.
- At 16 pixels the icon is only just legible. Where something smaller is needed, use the green dot alone.

## Colour

| Name   | Hex       | Use                                                                                         |
| ------ | --------- | ------------------------------------------------------------------------------------------- |
| Copper | `#E07A3F` | The cord. The brand's own colour. Not used for anything in the interface that means a state |
| Signal | `#22C55E` | The dot. In the app the same green means live: running blocks, the flow along a live edge   |
| Ink    | `#020617` | Backgrounds: the icon tile, the app's window                                                |
| Slate  | `#1E293B` | Edges and panels on ink                                                                     |
| Paper  | `#F1F5F9` | The wordmark on dark backgrounds; text                                                      |

Ink, Slate, Paper and Signal are Tailwind's slate-950, slate-800, slate-100 and green-500, so the artwork and the
editor share one palette. The interface keeps its own meanings for colour: green for running, amber for
warnings, red for errors, sky blue for focus and selection. Copper stays out of those so that it never looks like
a warning.

## Type

The interface uses the system's own typeface (Segoe UI on Windows): it is what an operator's other tools use, and
it costs nothing to load under the app's content security policy. Nothing else is needed; the wordmark is
artwork, not text.

## Voice

Calm, plain and exact, the way a good engineer talks during a show. Say what is happening and what to do about it.
"The destination refused the key. Check it and start the output again", not "Oops! Something went wrong."

Lines that can be used:

- _Build your stream. It stays up._
- _A control room in blocks._
- _Every output, always on._
