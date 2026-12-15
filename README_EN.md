# WizDeck

**Feed it raw material — get a finished deck. Edit anything. Export is native PowerPoint.**

![The workbench with a finished deck on the canvas](docs/screenshots/workbench.png)

WizDeck is an open-source AI presentation engine. Give it material — Word, PDF, PPT, TXT,
or a pasted paragraph — and it turns it into an **outline you can read and change**. Edit
the titles, add or drop pages, and it draws every page and lands it as a **native**
PowerPoint: real tables, real charts, editable equations — not screenshots. The result
appears on the canvas you are already editing, so you can drag it, fix it, present it and
export it.

- **Generator**: the model draws each page, a compiler emits a native `.pptx`.
- **Editor**: open it and you get a canvas you can drag, edit and present from; the export
  is native PowerPoint, not a picture.
- **One canvas**: generation is not "another thing on another page" — the deck lands on the
  canvas you are editing.

---

## The workbench

One screen, four areas, no mode switch:

| Area | Contents |
|---|---|
| **Top bar** | Logo, project name, undo/redo, insert tools (text / shape / image / media / table / chart / code), autosave state, save & help |
| **Left AI panel** | One flow: material → outline (editable) → finished-deck brief |
| **Centre** | Page thumbnails, the PPT canvas, page switching, present & zoom |
| **Right properties panel** | Page properties, layer manager, theme & palette |

![Layers](docs/screenshots/panel-layers.png)

![Theme](docs/screenshots/panel-theme.png)

---

## A real run

Every screenshot below comes from a real run: a real model went through
"material → outline → deck", and the interface was captured as it was.

### 1 · Material → outline

Upload a file or paste text; set the topic, audience, page count and style.

![Creation panel](docs/screenshots/create-panel.png)

Planning streams, so the panel shows how many characters have arrived — you can tell
whether it is working or stuck.

![Planning](docs/screenshots/planning.png)

What comes back is an outline a human can change: every page is a card with a layout
thumbnail, title, layout dropdown, speaker notes and content, plus a short tip on how that
page should be written.

![Editable outline](docs/screenshots/outline.png)

![Page structure](docs/screenshots/outline-pages.png)

### 2 · The deck lands on the canvas

![Deck brief](docs/screenshots/deck-brief.png)

![Generated cover](docs/screenshots/cover-slide.png)

### 3 · Data pages are real tables and charts

Pages that carried data in the outline come out as real tables and charts in PowerPoint —
selectable, editable, not drawn boxes.

![Data page](docs/screenshots/data-page.png)

### 4 · Present and export

The present button sits at the bottom-right of the canvas. The export routes live in one
menu under **「保存」**: PowerPoint, high-fidelity PowerPoint (native equations), PDF, a
single-file web page, and images of every slide.

![Presenting](docs/screenshots/present.png)

![Export menu](docs/screenshots/export-menu.png)

### 5 · Deck library and model settings

Generated decks live in the server-side library and can be reopened at any time. The model
endpoint, model name and API key are configured in the browser — the key is sent to the
same-origin back end only, and the server never echoes it back.

![My decks](docs/screenshots/deck-list.png)

![Model settings](docs/screenshots/model-settings.png)

---

## What you ship

**A finished deck is one file**: a self-contained `.wizdeck.html` that opens on a
double-click, works offline, and can be sent as an attachment — nothing to install on the
other end. Open it and you can read it, change it and present it.

**But producing it needs a back end**: going from material to a deck, exporting native
PPTX, packaging the single file, the deck library, images and narration all run
server-side (model keys live on the server; the browser never talks to the model
directly). The single file is therefore the **delivery format of a finished deck**, not a
production tool: it edits and presents offline, but it cannot generate a new deck from
material on its own.

## How it is built

| | |
|---|---|
| Front end | Editor / presenter / speaker view (editing and presenting work offline) |
| Back end | Zero-dependency HTTP service + a framework-free core (Node standard library only): generation, export, library |
| Generation | Each page is designed, then a compiler emits a native PPTX |
| Conversion | Native PPTX round-trip (tables, charts, shapes, text, equations) |
| License | MIT (the upstream components are MIT too) |

## Who it is for

- **Teachers and curriculum teams**: give it material, get an outline you can change, then
  a full deck — editing one title is far cheaper than regenerating the whole thing.
- **Teams that report outward**: data pages are real tables and charts, and the exported
  PowerPoint stays editable — no flattened images.
- **Anything that has to travel**: export the finished deck as one `.wizdeck.html` and
  send it — it still opens and presents with no network.

---

## More

| | |
|---|---|
| Run it / deploy it / configure it / HTTP API / tests | **[server/README.md](server/README.md)** |
| Version history | **[docs/CHANGELOG.md](docs/CHANGELOG.md)** |
| 中文版 | **[README.md](README.md)** |
| License | [LICENSE](LICENSE) · [third-party notices](THIRD_PARTY_NOTICES.md) · [per-area changes](NOTICE-WIZDECK.md) |
