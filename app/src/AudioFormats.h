// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later

#pragma once

#include <JuceHeader.h>

namespace collabgod
{
    /** Reads a file named `.aifc` with JUCE's AIFF reader (#196). JUCE chooses a format by a file's
        extension, and its AIFF format knows only `.aiff` and `.aif`, though it reads AIFF-C
        (`NONE`, `twos`, `sowt` and `fl32`) by the header, as the sample hashing does.

        A format of its own rather than a subclass of `juce::AiffAudioFormat`: a format manager
        asserts in a Debug build when two formats share a name, and the name is set by
        `AiffAudioFormat`'s constructor. The readers it makes still call themselves "AIFF file".
        It claims a file by its `.aifc` extension alone, never by a macOS type code as JUCE's AIFF
        format does, so it never comes between another file and the format that reads it. Read
        only: it makes no writers. */
    class AifcAudioFormat final : public juce::AudioFormat
    {
    public:
        AifcAudioFormat();

        bool canHandleFile (const juce::File&) override;
        juce::Array<int> getPossibleSampleRates() override;
        juce::Array<int> getPossibleBitDepths() override;
        bool canDoStereo() override;
        bool canDoMono() override;

        juce::AudioFormatReader* createReaderFor (juce::InputStream*, bool deleteStreamIfOpeningFails) override;
        juce::MemoryMappedAudioFormatReader* createMemoryMappedReader (const juce::File&) override;
        juce::MemoryMappedAudioFormatReader* createMemoryMappedReader (juce::FileInputStream*) override;

        std::unique_ptr<juce::AudioFormatWriter> createWriterFor (std::unique_ptr<juce::OutputStream>&,
                                                                  const juce::AudioFormatWriterOptions&) override;
        using juce::AudioFormat::createWriterFor;

    private:
        juce::AiffAudioFormat aiff;
    };

    /** The formats the app reads the files a person adds with: `.aifc` first, so that it is read as
        AIFF on every system (on macOS, Core Audio would take it otherwise), then JUCE's basic ones. */
    void registerSampleFormats (juce::AudioFormatManager&);

    /** Teaches the engine's format manager `.aifc`, so that the engine plays what the app accepts.
        Call it once, before the engine reads a file. On macOS, Tracktion asks Core Audio before
        any format added here, and Core Audio reads `.aifc` too. */
    void addSampleFormats (tracktion::engine::AudioFileFormatManager&);
}
