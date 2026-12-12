# README image sources

The README's diagrams and screenshot frames are HTML pages rendered to PNG at 2x with Chromium.

| Page | Output |
| --- | --- |
| `banner.html` | `banner-dark.png`, `banner-light.png` (`?theme=light`) |
| `workflow.html` | `how-it-works-dark.png`, `how-it-works-light.png` |
| `card-types.html` | `card-types-dark.png`, `card-types-light.png` |
| `frame.html` | Window frames used for earlier screenshots |

## Fonts

The pages use the typefaces of the LearnHarness interface. Copy them into a `fonts/` folder here, which Git ignores:

- `fonts/cmunbx.ttf`: CMU Serif Bold Extended, from `public/fonts/` in the LearnHarness app or source tree.
- `fonts/jbmono-latin.woff2`: JetBrains Mono, Latin subset.
- `fonts/sourcesans-latin.woff2`: Source Sans 3, Latin subset.
- `fonts/tex-svg.js`: MathJax 3, from `node_modules/mathjax/es5/tex-svg.js`.

All three typefaces are under the SIL Open Font License.

## Render

Install `playwright-core` somewhere, then:

```sh
PLAYWRIGHT_CORE=/path/to/playwright-core/index.mjs CHROME="/path/to/chrome" \
  node render.mjs "workflow.html?theme=light" ../how-it-works-light.png
```

`frame.html` takes query parameters: `src` (screenshot path), `crop=x,y,w,h` in CSS pixels of a 1440 by 900 viewport, `chrome=0` to drop the title bar, `pad=top,right,bottom,left`, and `over`, `ocrop` and `opos=x,y` to float a cropped dialog over the frame.

## Screenshots

For full LearnHarness screens such as `choose-ideas.png`, run a scratch server with separate `LH_DATA_DIR` and `LH_AUTH_FILE` paths, synthetic sessions and a fake AnkiConnect. Capture at 2x device scale. Never use real graph data or a real Anki profile.

For `write.png` and `topics.png`, run these commands from the repository root. Point `LH_CSS` at the compiled LearnHarness theme stylesheet. Keep its sibling `../media/` folder in place for the fonts. The 1.0.0 screenshots use the LearnHarness 0.8.0 theme.

```sh
npm run build
LH_CSS=/path/to/standalone/.next/static/chunks/theme.css \
  PLAYWRIGHT_CORE=/path/to/playwright-core/index.mjs CHROME=/path/to/chrome \
  node docs/images/readme/src/render-panels.mjs
```

The script mounts `dist/main.js` with the plugin stylesheet in Chromium. It supplies synthetic sessions and review results, uses stand-ins for the host controls and captures the two panels at 2x. It does not start LearnHarness or test the connection to Anki. Check both PNGs and the README alt text before committing.
