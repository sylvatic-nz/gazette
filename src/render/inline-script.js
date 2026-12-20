// The single, canonical way to put a value into an inline <script> (classic or
// module). Every value interpolated into an inline script — in the static target
// and in the snapshot harness — goes through this helper, so no author-controlled
// value can break out of the <script> element.
//
// JSON.stringify alone is not enough: it does not escape `/`, so a string
// containing `</script>` would close the script element (the HTML parser ends a
// <script> at the first literal `</script>`, whatever the JS string context) and
// inject markup. It also silently turns `undefined`, functions and symbols into
// `undefined` or drops them, which would emit a malformed or surprising script.

// Serialize any JSON-compatible value as a JS expression that is safe inside an
// inline <script>. Escapes `<`, `>` and `&` (so `</script>`, `<!--`, `<script`
// and an XHTML/attribute `&` context are all safe) and the U+2028 / U+2029 line
// terminators (invalid in JS string literals). Throws on `undefined`, functions
// and symbols rather than emitting a silent `undefined`.
export function jsonForScript(value) {
  const json = JSON.stringify(value);
  if (json === undefined) {
    throw new Error(
      `jsonForScript: value is not JSON-serializable (undefined, a function, or a symbol)`
    );
  }
  return json
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}
