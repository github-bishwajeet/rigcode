/**
 * The Glass style's lens: like Apple's Liquid Glass, glass bends what's behind it near its edges.
 * An SVG displacement filter does this (used from index.css as `backdrop-filter: url(#rig-lens)`).
 * Only Chromium (the desktop app, Android's WebView, Chrome and Edge) applies SVG filters to the
 * backdrop, so the `glass-lens` class on <html> is set only there; elsewhere glass is a clear blur.
 */
const ID = "rig-lens";

/** A displacement map: mid-grey (no shift) in the middle, ramping at the edges so the rim of a
 *  glass piece pulls in what lies just outside it, the way a curved glass edge does. */
function lensMap(): string {
  const n = 128;
  const band = 0.16; // how far in from each edge the glass curves, as a share of its size
  const canvas = document.createElement("canvas");
  canvas.width = n;
  canvas.height = n;
  const ctx = canvas.getContext("2d");
  if (!ctx) return "";
  const img = ctx.createImageData(n, n);
  const curve = (d: number) => {
    const t = Math.max(0, 1 - d / band);
    return t * t;
  };
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const u = (x + 0.5) / n;
      const v = (y + 0.5) / n;
      const i = (y * n + x) * 4;
      img.data[i] = Math.round(128 + 127 * (curve(1 - u) - curve(u)));
      img.data[i + 1] = Math.round(128 + 127 * (curve(1 - v) - curve(v)));
      img.data[i + 2] = 128;
      img.data[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas.toDataURL("image/png");
}

function chromium(): boolean {
  const brands = (navigator as { userAgentData?: { brands?: { brand: string }[] } }).userAgentData
    ?.brands;
  if (brands) return brands.some((b) => b.brand === "Chromium");
  return /\bChrome\/\d/.test(navigator.userAgent) && !/\bCriOS\//.test(navigator.userAgent);
}

let installed = false;

/** Adds the lens filter to the page once, and marks <html> when the browser can use it. */
export function installLens(): void {
  if (installed || typeof document === "undefined" || !chromium()) return;
  const map = lensMap();
  if (!map) return;
  installed = true;
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("width", "0");
  svg.setAttribute("height", "0");
  svg.style.position = "absolute";
  svg.innerHTML = `<filter id="${ID}" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB">
  <feImage href="${map}" x="0" y="0" width="100%" height="100%" preserveAspectRatio="none" result="map"/>
  <feDisplacementMap in="SourceGraphic" in2="map" scale="36" xChannelSelector="R" yChannelSelector="G"/>
</filter>`;
  document.body.appendChild(svg);
  document.documentElement.classList.add("glass-lens");
}
