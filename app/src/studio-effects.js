// Studio's editable effect settings and project file format.
const ST_PROJECT_VERSION = 18;
const ST_FXKEYS = ["blur", "sharpen", "glow", "vignette", "shake", "chroma", "grain", "letterbox", "pixelate", "posterize", "motionBlur", "zoomBlur", "glitch", "vhs", "colorPop"];
const ST_FILTER_DEFAULTS = Object.fromEntries(ST_FXKEYS.map((key) => [key, 0]));
const ST_GRADE0 = { exposure: 0, temp: 0, tint: 0, hi: 0, sh: 0, vib: 0, splitSh: "#808080", splitHi: "#808080", splitAmt: 0, look: "none" };
const ST_FX0 = { ...ST_FILTER_DEFAULTS, popHue: 0, mirror: "none", flash: false, punch: false };
const ST_REGION_ANIMATED = {
  ...Object.fromEntries(ST_FXKEYS.map((key) => [key, [0, 1]])),
  strength: [0, 1], lightFlash: [0, 1], zoom: [1, 3], panX: [-1, 1], panY: [-1, 1],
};
const ST_FXR0 = {
  ...ST_FILTER_DEFAULTS, ...ST_GRADE0,
  blend: "add", strength: 1, lightFlash: 0, kf: null, kfEase: "smooth",
  rampIn: 0.2, rampOut: 0.2, popHue: 0, zoom: 1, panX: 0, panY: 0, contrast: 1, sat: 1,
};
const ST_OVFX0 = {
  rot: 0, spin: 0, flipH: false, flipV: false, blur: 0, bright: 1, contrast: 1, sat: 1,
  glow: 0, glowColor: "#ffffff", shake: 0, shadowOpacity: 0, shadowBlur: 16, shadowX: 8,
  shadowY: 8, shadowColor: "#000000", anim: "none", animDur: 0.4,
};
const ST_OVERLAY_ANIMATED = {
  blur: [0, 100], bright: [0, 3], contrast: [0, 3], sat: [0, 3], glow: [0, 150], shake: [0, 1],
};
const ST_OVERLAY_PARAMETERS = Object.keys(ST_OVFX0);
const ST_REGION_PARAMETERS = Object.keys(ST_FXR0).filter((key) => key !== "kf" && key !== "kfEase");

function stTakeEffectParameters(item, keys) {
  const parameters = {};
  for (const key of keys) {
    if (Object.hasOwn(item, key)) parameters[key] = item[key];
    delete item[key];
  }
  return parameters;
}

// The order of fxr is significant. An overlapping Mix block sees the result
// of the blocks preceding it, regardless of their timeline lane.
function stWriteProject(project) {
  const snapshot = JSON.parse(JSON.stringify(project));
  const animated = [...snapshot.clips, ...(snapshot.overlays ?? []), ...(snapshot.fxr ?? []), ...(snapshot.titles ?? [])];
  if ((snapshot.masterVolume != null && snapshot.masterVolume !== 100) ||
      Object.values(snapshot.mix || {}).some((bus) => bus.points?.length)) snapshot.v = 18;
  else if (snapshot.fxr?.some((region) => region.audioCensor)) snapshot.v = 17;
  else if (snapshot.overlays?.some((overlay) => overlay.camUnlinked)) snapshot.v = 15;
  else if (snapshot.cameraCuts?.length) snapshot.v = 14;
  else if (snapshot.layoutWebcam !== undefined || snapshot.inputsPos || snapshot.showInputs !== undefined) snapshot.v = 13;
  else if (animated.some((item) => Array.isArray(item.kfEase)) ||
      snapshot.clips.some((clip) => clip.opacity < 1 || clip.kf?.opacity?.length)) snapshot.v = 12;
  else if (snapshot.masterLimiter) snapshot.v = 11;
  else if (snapshot.fxr?.some((region) => !region.censor && !region.viz && ST_FXKEYS.some((key) => region.kf?.[key]?.length))) snapshot.v = 10;
  else if (snapshot.fxr?.some((region) => region.bypassed)) snapshot.v = 9;
  else if (snapshot.fxr?.some((region) => region.censor && region.targetOverlay)) snapshot.v = 8;
  else if (snapshot.overlays?.some((overlay) => overlay.activePresets?.length)) snapshot.v = 7;
  else snapshot.v = snapshot.fxr?.some((region) => region.targetOverlay) ? 6 : 5;
  for (const clip of snapshot.clips) {
    clip.effect = { type: "clip-adjustment", parameters: clip.fx ?? {} };
    delete clip.fx;
  }
  for (const region of snapshot.fxr ?? []) {
    if (region.audioCensor || region.censor || region.viz) continue;
    region.effect = { type: "adjustment", parameters: stTakeEffectParameters(region, ST_REGION_PARAMETERS) };
    if (region.kf != null || region.kfEase != null) {
      region.effect.animation = { keys: region.kf, easing: region.kfEase };
    }
    delete region.kf;
    delete region.kfEase;
  }
  for (const overlay of snapshot.overlays ?? []) {
    overlay.effect = { type: "overlay-adjustment", parameters: stTakeEffectParameters(overlay, ST_OVERLAY_PARAMETERS) };
  }
  return snapshot;
}

function stReadProjectEffects(project) {
  const version = project.v ?? 1;
  if (!Number.isInteger(version) || version < 1 || version > ST_PROJECT_VERSION) {
    throw new Error("This Studio project format isn't supported. Open it with a compatible version of EZGG.");
  }
  if (version < 5) return project;
  const read = (effect, type, allowedKeys) => {
    if (effect?.type !== type || !effect.parameters ||
        typeof effect.parameters !== "object" || Array.isArray(effect.parameters)) {
      throw new Error("This project contains unsupported effect settings.");
    }
    if (allowedKeys && Object.keys(effect.parameters).some((key) => !allowedKeys.includes(key))) {
      throw new Error("This project contains unsupported effect parameters.");
    }
    return effect.parameters;
  };
  return {
    ...project,
    clips: (project.clips ?? []).map(({ effect, ...clip }) => ({
      ...clip, fx: { ...read(effect, "clip-adjustment") },
    })),
    overlays: (project.overlays ?? []).map(({ effect, ...overlay }) => ({
      ...overlay, ...read(effect, "overlay-adjustment", ST_OVERLAY_PARAMETERS),
    })),
    fxr: (project.fxr ?? []).map((region) => {
      if (region.audioCensor || region.censor || region.viz) return region;
      const { effect, ...placement } = region;
      const parameters = read(effect, "adjustment", ST_REGION_PARAMETERS);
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
    ...(r.targetOverlay ? { targetOverlay: r.targetOverlay } : {}),
    ...keyframes,
  };
}
