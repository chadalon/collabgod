// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later

#pragma once

#include <JuceHeader.h>

namespace collabgod
{
    /** JUCE's AIFF reader for a file named `.aifc` (#196). JUCE chooses a format by a file's
        extension, and its AIFF format knows only `.aiff` and `.aif`, though it reads AIFF-C
        (`NONE`, `twos`, `sowt` and `fl32`) by the header, as the sample hashing does. This format
        claims `.aifc` and nothing else, so it never comes between a `.aif` file and JUCE's own. */
    class AifcAudioFormat final : public juce::AiffAudioFormat
    {
    public:
        juce::StringArray getFileExtensions() const override { return { ".aifc" }; }
    };

    /** The formats the app reads the files a person adds with: `.aifc` first, so that it is read as
        AIFF on every system (on macOS, Core Audio would take it otherwise), then JUCE's basic ones. */
    void registerSampleFormats (juce::AudioFormatManager&);

    /** Teaches the engine's format manager `.aifc`, so that the engine plays what the app accepts.
        Call it once, before the engine reads a file. On macOS, Tracktion asks Core Audio before
        any format added here, and Core Audio reads `.aifc` too. */
    void addSampleFormats (tracktion::engine::AudioFileFormatManager&);
}
