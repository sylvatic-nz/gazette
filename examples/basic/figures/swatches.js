// A small demo island that renders a palette as a grid of colour swatches. It
// exists to show the figure `stylesheet:` parameter: the component only builds
// semantic, class-named DOM (`.swatches`, `.chip`, `.chip__dot`, …) and sets the
// genuinely per-datum colour inline; everything else — the grid, the card, the
// hover lift, the rounded dot — comes from figures/swatches.css, which gazette
// inlines scoped to this figure's mount (so those class names can't collide with
// the rest of the page).
//
// The gazette figure contract: a pure render(container, data, opts) returning a
// lifecycle object. The host owns data loading and resize; a :trigger drives
// update(arg). Here update toggles a compact layout so the styled island is
// visibly interactive.
//
//   data = { colors: Array<{ variant, color, display_name, … }> }  // data/palette.json
//   update(arg) = "compact" | "comfortable"  (from a prose :trigger)

export function render(container, data, opts = {}) {
  const root = document.createElement("div");
  root.className = "swatches";
  container.appendChild(root);

  for (const c of data.colors) {
    const chip = document.createElement("div");
    chip.className = "chip";

    const dot = document.createElement("span");
    dot.className = "chip__dot";
    dot.style.background = c.color; // per-datum → inline; the rest is in the .css

    const name = document.createElement("span");
    name.className = "chip__name";
    name.textContent = c.display_name ?? c.variant;

    const hex = document.createElement("code");
    hex.className = "chip__hex";
    hex.textContent = c.color;

    chip.append(dot, name, hex);
    root.appendChild(chip);
  }

  return {
    element: root,
    resize() {}, // the stylesheet's grid reflows on its own
    // Toggle the compact modifier class; the stylesheet does the rest.
    update(arg) {
      root.classList.toggle("swatches--compact", arg === "compact");
    },
  };
}
