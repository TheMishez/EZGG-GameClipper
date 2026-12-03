// Studio's editable effect settings and project file format.
const ST_PROJECT_VERSION = 5;
const ST_FXKEYS = ["blur", "sharpen", "glow", "vignette", "shake", "chroma", "grain", "letterbox", "pixelate", "posterize", "motionBlur", "zoomBlur", "glitch", "vhs", "colorPop"];
const ST_FILTER_DEFAULTS = Object.fromEntries(ST_FXKEYS.map((key) => [key, 0]));
const ST_GRADE0 = { exposure: 0, temp: 0, tint: 0, hi: 0, sh: 0, vib: 0, splitSh: "#808080", splitHi: "#808080", splitAmt: 0, look: "none" };
const ST_FX0 = { ...ST_FILTER_DEFAULTS, popHue: 0, mirror: "none", flash: false, punch: false };
const ST_REGION_ANIMATED = {
  strength: [0, 1], lightFlash: [0, 1], zoom: [1, 3], panX: [-1, 1], panY: [-1, 1],
};
const ST_FXR0 = {
  ...ST_FILTER_DEFAULTS, ...ST_GRADE0,
  blend: "add", strength: 1, lightFlash: 0, kf: null, kfEase: "smooth",
  rampIn: 0.2, rampOut: 0.2, popHue: 0, zoom: 1, panX: 0, panY: 0, contrast: 1, sat: 1,
};
const ST_REGION_PARAMETERS = Object.keys(ST_FXR0).filter((key) => key !== "kf" && key !== "kfEase");

// The order of fxr is significant. An overlapping Mix block sees the result
// of the blocks preceding it, regardless of their timeline lane.
function stWriteProject(project) {
  const snapshot = JSON.parse(JSON.stringify(project));
  snapshot.v = ST_PROJECT_VERSION;
  for (const clip of snapshot.clips) {
    clip.effect = { type: "clip-adjustment", parameters: clip.fx ?? {} };
    delete clip.fx;
  }
  for (const region of snapshot.fxr ?? []) {
    if (region.censor || region.viz) continue;
    const parameters = {};
    for (const key of ST_REGION_PARAMETERS) {
      if (Object.hasOwn(region, key)) parameters[key] = region[key];
      delete region[key];
    }
    region.effect = { type: "adjustment", parameters };
    if (region.kf != null || region.kfEase != null) {
      region.effect.animation = { keys: region.kf, easing: region.kfEase };
    }
    delete region.kf;
    delete region.kfEase;
  }
  return snapshot;
}

function stReadProjectEffects(project) {
  const version = project.v ?? 1;
  if (!Number.isInteger(version) || version < 1 || version > ST_PROJECT_VERSION) {
    throw new Error("This Studio project format isn't supported. Open it with a compatible version of EZGG.");
  }
  if (version < 5) return project;
  const read = (effect, type) => {
    if (effect?.type !== type || !effect.parameters ||
        typeof effect.parameters !== "object" || Array.isArray(effect.parameters)) {
      throw new Error("This project contains unsupported effect settings.");
    }
    return effect.parameters;
  };
  return {
    ...project,
    clips: (project.clips ?? []).map(({ effect, ...clip }) => ({
      ...clip, fx: { ...read(effect, "clip-adjustment") },
    })),
    fxr: (project.fxr ?? []).map((region) => {
      if (region.censor || region.viz) return region;
      const { effect, ...placement } = region;
      const parameters = read(effect, "adjustment");
      if (Object.keys(parameters).some((key) => !ST_REGION_PARAMETERS.includes(key))) {
        throw new Error("This project contains unsupported effect parameters.");
      }
      return { ...placement, ...parameters, kf: effect.animation?.keys, kfEase: effect.animation?.easing };
    }),
  };
}

// The native renderer still accepts the existing export format. Keep its
// field names at this boundary so project keys can evolve independently.
function stExportFxRegion(region, total, keyframes) {
  const r = region;
  return {
    start: r.at, end: Math.min(total, r.at + r.dur), duration: r.dur,
    rampIn: r.rampIn, rampOut: r.rampOut, blend: r.blend,
    strength: r.strength, lightFlash: r.lightFlash, zoom: r.zoom, panX: r.panX, panY: r.panY,
    ...Object.fromEntries(ST_FXKEYS.map((key) => [key, r[key] ?? 0])),
    popHue: r.popHue ?? 0, exposure: r.exposure, temp: r.temp, tint: r.tint,
    highlights: r.hi, shadows: r.sh, vibrance: r.vib, contrast: r.contrast, saturation: r.sat,
    splitAmount: r.splitAmt, splitShadows: r.splitSh, splitHighlights: r.splitHi,
    ...keyframes,
  };
}
