#pragma once
#include <cstdint>

enum class Cue { ClipSaved = 201, ClipFailed, RecStart, RecStop, Mark, Mute, Unmute };

// Plays an embedded cue at `volume` percent (0-100). Async, never blocks the caller.
void PlayCue(Cue c, uint32_t volume);
