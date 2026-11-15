// A minimal demo island that pretty-prints its own inputs. It draws the figure's
// initial `opts` as a JSON code block, and whenever a prose :trigger fires it
// replaces that with the argument it was handed — so you can see exactly what
// each trigger passes through the gazette:update channel.
//
// The gazette figure contract: a pure render(container, data, opts) that returns
// a lifecycle object { element, resize, destroy, update }. The host owns data
// loading and resizing; this component touches neither `data` nor the width.
//
//   opts = whatever the figure's `opts:` block declared (a parsed object)
//   update(arg) = the payload from a :trigger (a string, or a parsed object)

export function render(container, data, opts = {}) {
  const root = document.createElement("div");

  const label = document.createElement("div");
  Object.assign(label.style, {
    fontSize: "0.82rem",
    color: "var(--ink-muted)",
    margin: "0 0 0.4rem",
  });

  const pre = document.createElement("pre");
  const code = document.createElement("code");
  pre.appendChild(code);

  root.append(label, pre);
  container.appendChild(root);

  // Show a value as pretty-printed JSON. Strings/objects/undefined all render
  // through JSON.stringify so the quoting makes the parsed type visible.
  function show(heading, value) {
    label.textContent = heading;
    code.textContent = JSON.stringify(value, null, 2);
  }

  show("initial opts", opts);

  return {
    element: root,
    resize() {},
    destroy() {
      root.remove();
    },
    // Every trigger payload — a bare string or a structured object — is shown as
    // it arrives, so the page doubles as a live view of the trigger channel.
    update(arg) {
      show("last trigger argument", arg);
    },
  };
}
