# thorve-shubham.github.io

Personal site — [thorve-shubham.github.io](https://thorve-shubham.github.io)

Hand-written HTML and CSS, and a WebGL scene written from scratch. No framework, no npm,
no build step, no dependencies.

## Preview locally

```
open index.html
```

Everything is relative-pathed and both scripts are classic scripts (no ES modules, no
`fetch`), so the page works opened straight off the filesystem over `file://`. To test
it exactly as GitHub Pages serves it:

```
python3 -m http.server 8000   # then open http://localhost:8000
```

## Deploy

```
git add -A && git commit -m "…" && git push
```

This is a GitHub Pages **user site**, so the root of `master` is served directly — no
Actions workflow and no `gh-pages` branch. Live in under a minute.

**When you change a CSS or JS file, bump its `?v=` in `index.html`.** Pages lets
browsers cache those files for 10 minutes; without a new version a returning visitor
can get the new page with the old stylesheet or script.

## Layout

```
index.html            the whole page — content is hand-written here
styles/tokens.css     palette, type, @font-face, spacing
styles/main.css       layout, components, responsive, reduced motion, print
js/site.js            scroll "director", impact readout, motion control, nav
js/scene.js           the WebGL scene (shaders, camera shots, quality tiers)
fonts/                Mona Sans + Martian Mono, self-hosted and subset (OFL)
assets/               portrait, résumé PDF, favicon, social card (og.jpg)
.nojekyll             tells GitHub Pages to skip its Jekyll pass
```

## How the page works

The page is one continuous camera move through the systems it describes. A fixed
`<canvas>` sits behind the text; every particle in it is an "event", and the vertex
shader places each one in a **formation** that matches the section beside it:

| Section         | `data-shot`   | What the scene shows                                        |
|-----------------|---------------|-------------------------------------------------------------|
| Hero            | `hero`        | six Kafka partitions streaming downstream                   |
| Impact          | `impact`      | a consumer group backing up, then clearing (scroll-scrubbed) |
| Numbers         | `numbers`     | the same stream from above, at full speed                   |
| Migration       | `migration`   | four on-prem racks cutting over, rack by rack, to 3 regions |
| Observability   | `observe`     | per-API traffic as live ridgelines                          |
| Experience      | `experience`  | the career as a log; the record you're reading lights up    |
| Projects → Edu  | `projects` …  | loose events at rest, out of focus                          |
| Contact         | `contact`     | all six partitions spiralling down into one inbox           |

`site.js` turns scroll position into a few numbers (`ST.state.shot`, `jam`, `migrate`,
`cursor`) and `scene.js` reads them every frame. Nothing per-particle runs on the CPU.

The light is drawn additively, then drawn again at quarter resolution, blurred, and
added back on top — a cheap bloom that makes dense light radiate (`GLOW` in
`scene.js`). Distant particles cool toward blue against the night background, so the
warm events read as warm.

**Editing content** is still just editing `index.html`. Each `<section>` with a
`data-shot` is one camera shot, in order; `data-caption` is the line the live readout
shows for it. To retarget a shot, edit its entry in `SHOTS` in `js/scene.js` — you can
experiment live from the browser console:

```js
Object.assign(ST.scene.shots.hero, { pos: [-14, 4, -7], fov: 38 }); ST.scene.redraw();
```

**Colour and type** live in `styles/tokens.css`: a blue-hour night with warm tungsten
light, and one saturated colour, the signal lime (sampled from the hoodie collar in the
portrait). Contrast values are noted inline there.

## Resilience

| Situation                              | What happens                                              |
|----------------------------------------|-----------------------------------------------------------|
| No JavaScript                          | full content, static                                      |
| No GPU acceleration                    | software WebGL at the lowest tier, still animated         |
| No WebGL / shader failure              | canvas removed, CSS atmosphere stays                      |
| Slow GPU                               | quality steps down on the median frame time of 2 s windows (load hitches ignored), and back up when there's headroom |
| Still slow at the lowest tier          | ambient motion stops; the scene only redraws on scroll    |
| `prefers-reduced-motion`               | motion off by default; shots dissolve instead of flying   |
| Tab hidden                             | rendering stops                                           |
| GPU context lost                       | everything is rebuilt on restore                          |
| Print                                  | a clean black-on-white résumé layout                      |
| Windows high contrast (forced colours) | scene hidden                                              |

The bottom-right readout reports the scene's own frame rate, point count and quality
tier, with a **Pause motion** button (also in the phone menu and the footer). The choice
is remembered.

Debug switches: `?gl=force` (allow software WebGL), `?tier=high|medium|low|minimal`,
`?t=12` (freeze the clock at 12 s for repeatable screenshots).

## Regenerating assets

- **Social card** — `assets/og.jpg` is a 1200×630 screenshot of the hero (headless Chrome,
  `?gl=force&t=14&tier=high`, nav and buttons hidden).
- **Fonts** — subset to Latin with `pyftsubset`; Mona Sans is also limited to
  `wdth 100–125, wght 380–860` with `fontTools.varLib.instancer` (98 KB → 64 KB).
- **Résumé** — replace `assets/Shubham-Thorve-Resume.pdf`, keeping the filename.
