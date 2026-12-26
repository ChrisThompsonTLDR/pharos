# Brand

## Name

The product is called Pharos. Write it with a capital P and no suffix ("Pharos", not "Pharos UI"). Pharos is an independent project, not made or endorsed by DBOS, Inc.

The word DBOS appears only where it names the database or the SDK that Pharos manages ("DBOS Transact", "a DBOS database", "DBOS schema 132"). It is never part of the product's name.

## Meaning

The Pharos of Alexandria was the lighthouse that guided ships into harbor. The product does the same for workflows: it shows where each one is and what state it is in.

## Logo

The mark is a lighthouse with two beams of light. The product name next to it is live text, never part of the image.

| File | Use it on |
| ---- | --------- |
| `public/pharos-mark.svg` | Light backgrounds. |
| `public/pharos-mark-dark.svg` | Dark backgrounds. |

These two files in `public/` are the only copy: the app serves them, next to the 32 px favicon and the 180 px Apple touch icon generated from the mark, and the README and the documentation site read them from there. Choose between the two by the reader's color scheme with `<picture>` and `prefers-color-scheme`, as the app header, the README and the documentation site do.

## Social card

`site/img/social-card.png` (1200 x 630) is the image that a link to the site, the documentation or an instance of the app shows when someone shares it. Its source is `site/social-card.html`. After a change, render it again from the root of the repository:

```sh
chromium --headless --hide-scrollbars --allow-file-access-from-files --window-size=1200,630 \
  --screenshot=site/img/social-card.png "file://$PWD/site/social-card.html"
```

The app names the copy on `https://pharos.foo`, because a preview needs a full address. Only the service that makes the preview loads it; the browser of a person who uses the app does not.

## Colors

| Name | Value | Role |
| ---- | ----- | ---- |
| Navy | `#0B2545` | Tower and lantern roof on light backgrounds; the window band on dark ones. |
| Amber | `#F2A900` | The lantern and the beams (beams at 38 percent opacity). |
| Cream | `#F4F1EA` | Tower and lantern roof on dark backgrounds; the window band on light ones. |

## Size and clear space

The mark stays legible down to 16 px, the favicon size; do not use it smaller. Leave clear space of at least a quarter of the mark's width on every side. Do not recolor, rotate, stretch or add effects to it.
