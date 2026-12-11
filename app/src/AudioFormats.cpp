// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later

#include "AudioFormats.h"

namespace collabgod
{
    AifcAudioFormat::AifcAudioFormat() : juce::AudioFormat ("AIFF-C file", ".aifc") {}

    bool AifcAudioFormat::canHandleFile (const juce::File& file)
    {
        return file.hasFileExtension (".aifc");
    }

    juce::Array<int> AifcAudioFormat::getPossibleSampleRates()
    {
        return aiff.getPossibleSampleRates();
    }

    juce::Array<int> AifcAudioFormat::getPossibleBitDepths()
    {
        return aiff.getPossibleBitDepths();
    }

    bool AifcAudioFormat::canDoStereo()
    {
        return aiff.canDoStereo();
    }

    bool AifcAudioFormat::canDoMono()
    {
        return aiff.canDoMono();
    }

    juce::AudioFormatReader* AifcAudioFormat::createReaderFor (juce::InputStream* in, bool deleteStreamIfOpeningFails)
    {
        return aiff.createReaderFor (in, deleteStreamIfOpeningFails);
    }

    juce::MemoryMappedAudioFormatReader* AifcAudioFormat::createMemoryMappedReader (const juce::File& file)
    {
        return aiff.createMemoryMappedReader (file);
    }

    juce::MemoryMappedAudioFormatReader* AifcAudioFormat::createMemoryMappedReader (juce::FileInputStream* in)
    {
        return aiff.createMemoryMappedReader (in);
    }

    std::unique_ptr<juce::AudioFormatWriter> AifcAudioFormat::createWriterFor (std::unique_ptr<juce::OutputStream>&,
                                                                               const juce::AudioFormatWriterOptions&)
    {
        return nullptr;
    }

    void registerSampleFormats (juce::AudioFormatManager& formats)
    {
        // A manager reads a file with the first format that claims it.
        formats.registerFormat (new AifcAudioFormat(), false);
        formats.registerBasicFormats();
    }

    void addSampleFormats (tracktion::engine::AudioFileFormatManager& formats)
    {
        // Read only: the engine never writes one. Memory-mapped like Tracktion's own AIFF.
        formats.addFormat ([] { return new AifcAudioFormat(); }, false, true);
    }
}
