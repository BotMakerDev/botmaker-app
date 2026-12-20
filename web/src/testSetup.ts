/*
 * Node 25 and later have their own Web Storage globals, which are undefined without --localstorage-file and hide
 * jsdom's when vitest copies the window's globals. The tests mean jsdom's: put them back where Node's hide them.
 * Node 24 (CI) has none, and this does nothing there.
 */
const dom = (globalThis as { jsdom?: { window: Window } }).jsdom;
if (dom) {
  for (const name of ["localStorage", "sessionStorage"] as const) {
    if ((globalThis as Record<string, unknown>)[name] === undefined) {
      Object.defineProperty(globalThis, name, { value: dom.window[name], configurable: true, writable: true });
    }
  }
}
