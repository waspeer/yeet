// The animated background of every page (`#shader-bg` in layout()): a black
// and white swirl, dithered. Drawn with the `shaders` library's core
// renderer, the one its Solid component wraps, because only the renderer can
// be paused: stopAnimation() ends the frame loop and the last frame stays on
// the canvas (a resize still draws one new frame at the new size).
//
// Every frame costs main-thread CPU (an iPhone: about 60% while idle, 0%
// without the shader, measured in Safari's Web Inspector), so it only runs
// when nothing needs the device more:
// - not while an upload runs (main.ts sets `data-uploading` on <html>);
// - not while the page is hidden;
// - not with `prefers-reduced-motion: reduce`: then it draws its first frame
//   and stops, the same dithered look standing still.
// `#shader-bg[data-shader]` says which ("running" or "paused").

import {
  createUniformsMap,
  shaderRenderer,
  type ComponentDefinition,
  type NodeMetadata,
} from "shaders/core";
import { componentDefinition as dither } from "shaders/core/Dither";
import { componentDefinition as swirl } from "shaders/core/Swirl";
import { vec4 } from "three/tsl";

/** The layers, bottom first, with their props (the rest are the library's defaults). */
const LAYERS: [ComponentDefinition, Record<string, unknown>][] = [
  [swirl, { colorA: "#000000", colorB: "#ffffff", detail: 0.5 }],
  [dither, { pixelSize: 16, pattern: "bayer4" }],
];

/** What the Solid component passes for a layer without a transform. */
const NO_TRANSFORM = {
  offsetX: 0,
  offsetY: 0,
  rotation: 0,
  scale: 1,
  anchorX: 0.5,
  anchorY: 0.5,
  edges: "transparent",
};

const root = document.getElementById("shader-bg");
if (root) start(root).catch((err: unknown) => console.error("[shader-bg]", err));

async function start(container: HTMLElement): Promise<void> {
  const canvas = document.createElement("canvas");
  canvas.style.cssText = "width:100%;height:100%;display:block";
  container.append(canvas);

  const renderer = shaderRenderer();
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  const html = document.documentElement;
  let ready = false;

  const shouldRun = () =>
    !reducedMotion.matches &&
    document.visibilityState !== "hidden" &&
    !html.hasAttribute("data-uploading");
  // three's WebGPURenderer runs a requestAnimationFrame loop of its own
  // from init on, whether or not anything is drawn (`_animation`, internal;
  // its WebGLRenderer starts and stops it with the animation loop). So a
  // pause stops that one too, and a resume starts it once more.
  const ownLoop = () =>
    (
      renderer.getInternalRenderer() as unknown as {
        _animation?: { start(): void; stop(): void; _requestId: unknown };
      } | null
    )?._animation;
  const apply = () => {
    if (!ready) return;
    const run = shouldRun();
    const loop = ownLoop();
    if (run) {
      if (loop && loop._requestId === null) loop.start();
      renderer.startAnimation();
    } else {
      renderer.stopAnimation();
      loop?.stop();
    }
    container.dataset["shader"] = run ? "running" : "paused";
  };

  // Ready once a frame with every layer is drawn; two frames more, so the
  // still (reduced motion, or a page opened mid-upload) is never a frame
  // the GPU has not finished.
  const becomeReady = () => {
    if (ready) return;
    ready = true;
    apply();
  };
  renderer.setOnReady(() => requestAnimationFrame(() => requestAnimationFrame(becomeReady)));
  // Should the renderer never report ready, still let the conditions apply.
  setTimeout(becomeReady, 5000);
  await renderer.initialize({ canvas, enablePerformanceTracking: false });

  const rootId = "shader-bg-root";
  renderer.registerNode(
    rootId,
    (({ childNode }: { childNode?: unknown }) =>
      childNode ?? vec4(0, 0, 0, 0)) as unknown as ComponentDefinition["fragmentNode"],
    null,
    null,
    {},
  );
  LAYERS.forEach(([definition, props], renderOrder) => {
    const id = `shader-bg-${definition.name}`;
    const defaults = Object.fromEntries(
      Object.entries(definition.props).map(([key, config]) => [key, config.default]),
    );
    const uniforms = createUniformsMap(
      definition,
      { blendMode: "normal", visible: true, ...defaults, ...props },
      id,
    );
    const metadata = {
      blendMode: "normal",
      opacity: undefined,
      visible: true,
      renderOrder,
      transform: NO_TRANSFORM,
    } as NodeMetadata;
    renderer.registerNode(id, definition.fragmentNode, rootId, metadata, uniforms, definition);
  });

  document.addEventListener("visibilitychange", apply);
  reducedMotion.addEventListener("change", apply);
  new MutationObserver(apply).observe(html, {
    attributes: true,
    attributeFilter: ["data-uploading"],
  });
}
