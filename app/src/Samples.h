// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later

#pragma once

#include "BridgeContract.h"
#include "ProjectHost.h"

#include <array>
#include <atomic>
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

    /** SHA-256, fed a piece at a time, so that one read of a file can feed two hashes.
        juce::SHA256 only hashes a whole stream at once. */
    class Sha256
    {
    public:
        void update (const void* data, size_t bytes);
        /** The hash of everything given, 64 lowercase hex digits. Call it once. */
        juce::String finish();

    private:
        void compress();

        std::array<juce::uint32, 8> state { 0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
                                            0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19 };
        std::array<juce::uint8, 64> block {};
        size_t filled = 0;
        juce::uint64 total = 0;
    };

    /** Set to stop work on samples: the app is closing. */
    using StopFlag = std::atomic<bool>;

    struct SampleHashes
    {
        /** Why there are no hashes, to follow the file's name: "cannot be read". */
        juce::String error;
        /** The error is that `stop` was set. */
        bool stopped = false;
        /** SHA-256 of the file's bytes, 64 lowercase hex digits. */
        juce::String fileHash;
        /** SHA-256 of the canonical descriptor and then the samples as little-endian signed values
            (ADR-0008), for PCM WAV, AIFF and AIFF-C; empty for anything else. */
        juce::String audioHash;
    };

    /** Both of a file's hashes, from one read of it, so that both are of the same bytes (ADR-0008).
        Stops early, with an error, once `stop` is set. Blocking: call it off the message thread. */
    SampleHashes hashSample (const juce::File&, const StopFlag* stop = nullptr);

    /** A sample read whole: its info, or why it cannot be a clip. */
    struct SampleReading
    {
        juce::String error;
        bridge::SampleInfo info;
    };

    /** Hashes `file` and reads its format: what `analyseSample` answers. Blocking: call it off the
        message thread. */
    SampleReading analyseSample (const juce::File& file, juce::AudioFormatManager&, const StopFlag* stop = nullptr);

    struct LengthReading
    {
        juce::String error;
        bridge::SampleLength length;
    };

    /** Reads only `file`'s format, for its length: what `sampleLength` answers. Neither hashes nor
        decodes it, but opens it, so call it off the message thread. */
    LengthReading readSampleLength (const juce::File& file, juce::AudioFormatManager&);

    struct PeaksReading
    {
        juce::String error;
        bridge::SamplePeaks peaks;
    };

    /** Decodes `file` and gives the lowest and highest sample of every `framesPerPeak` frames over all
        channels, quantised as the page's `buildPeaks` does (packages/interface/src/timeline/peaks.ts).
        Blocking: call it off the message thread. */
    PeaksReading readPeaks (const juce::File& file, int framesPerPeak, juce::AudioFormatManager&,
                            const StopFlag* stop = nullptr);

    /** The most frames per peak `readPeaks` takes; the page asks for 256. */
    constexpr int maxFramesPerPeak = 65536;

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
        /** Stops the file being read, and the ones waiting, without reading them. */
        ~SampleHost();

        void analyseSample (const bridge::SamplePath&, const bridge::Reply<bridge::SampleInfo>&);
        void sampleLength (const bridge::SamplePath&, const bridge::Reply<bridge::SampleLength>&);
        void samplePeaks (const bridge::PeaksRequest&, const bridge::Reply<bridge::SamplePeaks>&);
        void chooseAudioFiles (const bridge::AudioFilesDialog&, const bridge::Reply<bridge::AudioFiles>&);

    private:
        std::shared_ptr<juce::AudioFormatManager> formatManager;
        const std::shared_ptr<StopFlag> stopping;
        const Background background;
        const AudioFileDialogs dialogs;

        JUCE_DECLARE_NON_COPYABLE (SampleHost)
    };

    /** `CollabGod --sample-test`: the hashes of the files in app/test/samples against the spike's, the
        format and peaks of each, and the sample functions through the bridge. Returns the exit code. */
    int runSampleTests();
}
