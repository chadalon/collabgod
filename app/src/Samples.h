// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later

#pragma once

#include "BridgeContract.h"
#include "ProjectHost.h"

#include <functional>
#include <optional>

namespace collabgod
{
    /** Where the samples of a PCM WAV, AIFF or AIFF-C file are, and how they are stored. */
    struct PcmLayout
    {
        bool isFloat = false;
        /** Container bits per sample: 8, 16, 24, 32 or 64. */
        int bits = 0;
        int channels = 0;
        double sampleRate = 0;
        bool bigEndian = false;
        /** 8-bit WAV is unsigned; everything else here is signed. */
        bool unsigned8 = false;
        /** The first byte of the first frame. */
        juce::int64 dataOffset = 0;
        /** Bytes of whole frames that are in the file. */
        juce::int64 dataLength = 0;
        juce::int64 frames = 0;
    };

    /** The layout of a PCM WAV, AIFF or AIFF-C file, or nothing, with `reason` saying why: any other
        format, RF64, compressed AIFF-C, or a damaged header. Reads only the chunk headers. A port of
        `spikes/sample-index/src/pcm.ts`, which ADR-0008 is based on. */
    std::optional<PcmLayout> readPcmLayout (juce::InputStream&, juce::String& reason);

    /** What the audio hash starts with: two files share an audio hash only if they agree on this and
        on every sample. Container and byte order are left out. */
    juce::String canonicalDescriptor (const PcmLayout&);

    /** SHA-256 of a file's bytes, 64 lowercase hex digits; empty if it cannot be read. */
    juce::String fileSha256 (const juce::File&);

    /** SHA-256 of the canonical descriptor and then the samples as little-endian signed values (ADR-0008);
        empty if the samples cannot be read. */
    juce::String audioSha256 (const juce::File&, const PcmLayout&);

    /** A sample read whole: its info, or why it cannot be a clip. */
    struct SampleReading
    {
        juce::String error;
        bridge::SampleInfo info;
    };

    /** Hashes `file` and reads its format: what `analyseSample` answers. Blocking: call it off the
        message thread. */
    SampleReading analyseSample (const juce::File& file, juce::AudioFormatManager&);

    struct PeaksReading
    {
        juce::String error;
        bridge::SamplePeaks peaks;
    };

    /** Decodes `file` and gives the lowest and highest sample of every `framesPerPeak` frames over all
        channels, quantised as the page's `buildPeaks` does (packages/interface/src/timeline/peaks.ts).
        Blocking: call it off the message thread. */
    PeaksReading readPeaks (const juce::File& file, int framesPerPeak, juce::AudioFormatManager&);

    /** Shows a dialog to pick audio files and answers on the message thread: none if cancelled. */
    using AudioFileDialogs =
        std::function<void (const bridge::AudioFilesDialog&, std::function<void (bridge::AudioFiles)>)>;

    /** The system's own dialog, through juce::FileChooser, for the formats a SampleHost reads. */
    AudioFileDialogs systemAudioFileDialogs();

    /** No dialog: always picks `files`. For the bridge self-check and the tests. */
    AudioFileDialogs fixedAudioFileDialogs (const juce::StringArray& files);

    /**
        The app's side of samples (#32): reading an audio file a person adds, hashing it and finding
        its peaks, off the message thread, and the dialog to import some. The page decides what
        becomes of them; nothing here changes the session.

        Everything here is called on the message thread, and every reply is given there.
    */
    class SampleHost
    {
    public:
        SampleHost (Background, AudioFileDialogs);

        void analyseSample (const bridge::SamplePath&, const bridge::Reply<bridge::SampleInfo>&);
        void samplePeaks (const bridge::PeaksRequest&, const bridge::Reply<bridge::SamplePeaks>&);
        void chooseAudioFiles (const bridge::AudioFilesDialog&, const bridge::Reply<bridge::AudioFiles>&);

    private:
        std::shared_ptr<juce::AudioFormatManager> formatManager;
        const Background background;
        const AudioFileDialogs dialogs;

        JUCE_DECLARE_NON_COPYABLE (SampleHost)
    };

    /** `CollabGod --sample-test`: the hashes of the files in app/test/samples against the spike's, the
        format and peaks of each, and the sample functions through the bridge. Returns the exit code. */
    int runSampleTests();
}
