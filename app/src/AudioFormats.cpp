// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later

#include "AudioFormats.h"

namespace collabgod
{
    void registerSampleFormats (juce::AudioFormatManager& formats)
    {
        // A manager reads a file with the first format that claims its name.
        formats.registerFormat (new AifcAudioFormat(), false);
        formats.registerBasicFormats();
    }

    void addSampleFormats (tracktion::engine::AudioFileFormatManager& formats)
    {
        // Read only: the engine never writes one. Memory-mapped like Tracktion's own AIFF.
        formats.addFormat ([] { return new AifcAudioFormat(); }, false, true);
    }
}
