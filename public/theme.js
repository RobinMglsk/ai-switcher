// Runs before first paint (loaded synchronously in <head>) so the page never flashes the wrong theme.
(() => {
  const root = document.documentElement;
  const read = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
  const mode = ["dark", "light", "auto"].includes(read("mglsk-theme")) ? read("mglsk-theme") : "dark";
  const light = mode === "light" || (mode === "auto" && matchMedia("(prefers-color-scheme: light)").matches);
  root.dataset.theme = mode;
  root.dataset.themeResolved = light ? "light" : "dark";
})();
