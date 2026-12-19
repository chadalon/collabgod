// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Reading the audio files a person adds (#32): the file hash that is a sample's identity, the
// PCM audio hash beside it (ADR-0008), what the engine will play, and the finest level of its
// waveform. The audio hash is a port of the sample-index spike's (spikes/sample-index/src/pcm.ts
// and hash.ts); `--sample-test` checks that both give the same hashes for the files in
// app/test/samples.

#include "Samples.h"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <vector>

namespace collabgod
{
    namespace
    {
        constexpr int maxChunks = 4096;

        /** Reads exactly `bytes` at `position`, or fewer at the end of the stream. */
        juce::MemoryBlock readAt (juce::InputStream& in, juce::int64 position, int bytes)
        {
            juce::MemoryBlock block ((size_t) juce::jmax (0, bytes));
            if (bytes <= 0 || ! in.setPosition (position))
                return {};
            const auto got = in.read (block.getData(), bytes);
            block.setSize ((size_t) juce::jmax (0, got));
            return block;
        }

        juce::uint32 u32 (const juce::MemoryBlock& b, size_t at, bool bigEndian)
        {
            const auto* p = static_cast<const juce::uint8*> (b.getData()) + at;
            return bigEndian ? juce::ByteOrder::bigEndianInt (p) : juce::ByteOrder::littleEndianInt (p);
        }

        juce::uint16 u16 (const juce::MemoryBlock& b, size_t at, bool bigEndian)
        {
            const auto* p = static_cast<const juce::uint8*> (b.getData()) + at;
            return bigEndian ? juce::ByteOrder::bigEndianShort (p) : juce::ByteOrder::littleEndianShort (p);
        }

        /** A chunk id as text. A byte that is not printable ASCII (the start of an MP3, say) becomes
            '?', so it matches no id and never reaches juce::String as raw bytes. */
        juce::String fourCc (const juce::MemoryBlock& b, size_t at)
        {
            const auto* bytes = static_cast<const juce::uint8*> (b.getData()) + at;
            char text[5] {};
            for (size_t i = 0; i < 4; ++i)
                text[i] = bytes[i] >= 0x20 && bytes[i] < 0x7f ? (char) bytes[i] : '?';
            return juce::String (text);
        }

        int frameBytes (int bits, int channels)
        {
            return ((bits + 7) / 8) * channels;
        }

        /** Checks the layout and works out its frames from what is declared and what the file holds. */
        std::optional<PcmLayout> finish (PcmLayout layout, juce::int64 declaredLength, juce::int64 fileSize,
                                         std::optional<juce::int64> maxFrames, juce::String& reason)
        {
            if (layout.channels < 1 || layout.channels > 64)
            {
                reason = "bad channel count";
                return std::nullopt;
            }
            if (! (layout.sampleRate > 0) || layout.sampleRate > 10000000)
            {
                reason = "bad sample rate";
                return std::nullopt;
            }
            const auto bytesPerFrame = frameBytes (layout.bits, layout.channels);
            const auto available =
                juce::jmax ((juce::int64) 0, juce::jmin (declaredLength, fileSize - layout.dataOffset));
            auto frames = available / bytesPerFrame;
            if (maxFrames.has_value())
                frames = juce::jmin (frames, *maxFrames);
            layout.frames = frames;
            layout.dataLength = frames * bytesPerFrame;
            return layout;
        }

        std::optional<PcmLayout> readWav (juce::InputStream& in, juce::int64 fileSize, juce::String& reason)
        {
            struct Format
            {
                bool isFloat;
                int bits, channels;
                double sampleRate;
                int blockAlign;
            };
            std::optional<Format> format;
            juce::String unsupported;

            juce::int64 pos = 12;
            for (int n = 0; n < maxChunks && pos + 8 <= fileSize; ++n)
            {
                const auto header = readAt (in, pos, 8);
                if (header.getSize() < 8)
                    break;
                const auto id = fourCc (header, 0);
                const auto size = (juce::int64) u32 (header, 4, false);
                const auto body = pos + 8;

                if (id == "fmt ")
                {
                    if (size < 16)
                    {
                        reason = "short fmt chunk";
                        return std::nullopt;
                    }
                    const auto b = readAt (in, body, (int) juce::jmin (size, (juce::int64) 40));
                    if (b.getSize() < 16)
                    {
                        reason = "short fmt chunk";
                        return std::nullopt;
                    }
                    auto tag = u16 (b, 0, false);
                    if (tag == 0xfffe)
                    {
                        if (b.getSize() < 26)
                        {
                            reason = "short extensible fmt chunk";
                            return std::nullopt;
                        }
                        // The sub-format GUID starts with the real format tag.
                        tag = u16 (b, 24, false);
                    }
                    const int channels = u16 (b, 2, false);
                    const auto sampleRate = (double) u32 (b, 4, false);
                    const int blockAlign = u16 (b, 12, false);
                    const int bits = u16 (b, 14, false);
                    if (tag == 1 && (bits == 8 || bits == 16 || bits == 24 || bits == 32))
                        format = Format { false, bits, channels, sampleRate, blockAlign };
                    else if (tag == 3 && (bits == 32 || bits == 64))
                        format = Format { true, bits, channels, sampleRate, blockAlign };
                    else
                        unsupported = "wav format tag " + juce::String (tag) + " with " + juce::String (bits) + " bits";
                }
                else if (id == "data")
                {
                    if (unsupported.isNotEmpty())
                    {
                        reason = unsupported;
                        return std::nullopt;
                    }
                    if (! format.has_value())
                    {
                        reason = "data before fmt";
                        return std::nullopt;
                    }
                    if (format->blockAlign != frameBytes (format->bits, format->channels))
                    {
                        reason = "unexpected block align " + juce::String (format->blockAlign);
                        return std::nullopt;
                    }
                    PcmLayout layout;
                    layout.isFloat = format->isFloat;
                    layout.bits = format->bits;
                    layout.channels = format->channels;
                    layout.sampleRate = format->sampleRate;
                    layout.bigEndian = false;
                    layout.unsigned8 = ! format->isFloat && format->bits == 8;
                    layout.dataOffset = body;
                    return finish (layout, size, fileSize, std::nullopt, reason);
                }
                // Chunks are padded to an even length.
                pos = body + size + (size & 1);
            }
            reason = unsupported.isNotEmpty() ? unsupported : juce::String ("no data chunk");
            return std::nullopt;
        }

        /** IEEE 754 80-bit extended, as AIFF stores its sample rate. */
        double readExtended (const juce::MemoryBlock& b, size_t at)
        {
            const auto signExp = u16 (b, at, true);
            const auto hiBits = u32 (b, at + 2, true);
            const auto loBits = u32 (b, at + 6, true);
            if (hiBits == 0 && loBits == 0)
                return 0;
            const auto hi = (double) hiBits;
            const auto lo = (double) loBits;
            const auto exp = (int) (signExp & 0x7fff) - 16383 - 63;
            const double sign = (signExp & 0x8000) != 0 ? -1.0 : 1.0;
            return sign * (hi * 4294967296.0 + lo) * std::pow (2.0, exp);
        }

        std::optional<PcmLayout> readAiff (juce::InputStream& in, juce::int64 fileSize, bool isAifc,
                                           juce::String& reason)
        {
            struct Comm
            {
                int channels;
                juce::int64 frames;
                int bits;
                double sampleRate;
                bool isFloat;
                bool bigEndian;
            };
            std::optional<Comm> comm;
            std::optional<std::pair<juce::int64, juce::int64>> ssnd; // data offset, declared length

            juce::int64 pos = 12;
            for (int n = 0; n < maxChunks && pos + 8 <= fileSize; ++n)
            {
                const auto header = readAt (in, pos, 8);
                if (header.getSize() < 8)
                    break;
                const auto id = fourCc (header, 0);
                const auto size = (juce::int64) u32 (header, 4, true);
                const auto body = pos + 8;

                if (id == "COMM")
                {
                    const auto b = readAt (in, body, (int) juce::jmin (size, (juce::int64) 22));
                    if (b.getSize() < 18)
                    {
                        reason = "short COMM chunk";
                        return std::nullopt;
                    }
                    const int channels = (juce::int16) u16 (b, 0, true);
                    const auto frames = (juce::int64) u32 (b, 2, true);
                    const int sampleSize = (juce::int16) u16 (b, 6, true);
                    const auto sampleRate = readExtended (b, 8);
                    bool isFloat = false;
                    bool bigEndian = true;
                    int bits = ((sampleSize + 7) / 8) * 8;
                    if (isAifc)
                    {
                        if (b.getSize() < 22)
                        {
                            reason = "short AIFC COMM chunk";
                            return std::nullopt;
                        }
                        const auto kind = fourCc (b, 18);
                        if (kind == "NONE" || kind == "twos")
                        {
                        }
                        else if (kind == "sowt")
                            bigEndian = false;
                        else if (kind == "fl32" || kind == "FL32")
                        {
                            isFloat = true;
                            bits = 32;
                        }
                        else if (kind == "fl64" || kind == "FL64")
                        {
                            isFloat = true;
                            bits = 64;
                        }
                        else
                        {
                            reason = "aifc compression \"" + kind + "\"";
                            return std::nullopt;
                        }
                    }
                    if (! isFloat && bits != 8 && bits != 16 && bits != 24 && bits != 32)
                    {
                        reason = "aiff sample size " + juce::String (sampleSize);
                        return std::nullopt;
                    }
                    comm = Comm { channels, frames, bits, sampleRate, isFloat, bigEndian };
                }
                else if (id == "SSND")
                {
                    const auto b = readAt (in, body, 8);
                    if (b.getSize() < 8)
                    {
                        reason = "short SSND chunk";
                        return std::nullopt;
                    }
                    const auto offset = (juce::int64) u32 (b, 0, true);
                    ssnd = std::make_pair (body + 8 + offset, juce::jmax ((juce::int64) 0, size - 8 - offset));
                }
                // COMM may come after SSND, so walk on until both are known.
                if (comm.has_value() && ssnd.has_value())
                    break;
                pos = body + size + (size & 1);
            }
            if (! comm.has_value())
            {
                reason = "no COMM chunk";
                return std::nullopt;
            }
            if (! ssnd.has_value())
            {
                reason = "no SSND chunk";
                return std::nullopt;
            }
            PcmLayout layout;
            layout.isFloat = comm->isFloat;
            layout.bits = comm->bits;
            layout.channels = comm->channels;
            layout.sampleRate = comm->sampleRate;
            layout.bigEndian = comm->bigEndian;
            layout.unsigned8 = false;
            layout.dataOffset = ssnd->first;
            return finish (layout, ssnd->second, fileSize, comm->frames, reason);
        }

        /** A number as JavaScript writes it, for the descriptor the spike hashes: whole numbers without
            a point, others in the fewest digits that read back the same. */
        juce::String javascriptNumber (double value)
        {
            if (juce::exactlyEqual (std::floor (value), value) && std::abs (value) < 1e21)
                return juce::String ((juce::int64) value);
            char text[40] {};
            for (int digits = 1; digits <= 17; ++digits)
            {
                // The text always fits: at most 17 digits, a sign, a point and an exponent.
                (void) std::snprintf (text, sizeof (text), "%.*g", digits, value);
                if (juce::exactlyEqual (std::strtod (text, nullptr), value))
                    break;
            }
            return text;
        }

        /** A sample value in -1 to 1 as a byte, rounded down or up, as peaks.ts quantises. */
        int quantise (float v, bool up)
        {
            const auto unit = std::isfinite (v) ? juce::jlimit (-1.0f, 1.0f, v) : 0.0f;
            const auto scaled = ((double) unit + 1.0) * 127.5;
            return juce::jlimit (0, 255, (int) (up ? std::ceil (scaled) : std::floor (scaled)));
        }

        struct FileStamp
        {
            juce::int64 size = -1;
            juce::int64 modifiedMs = 0;

            bool operator== (const FileStamp& other) const
            {
                return size == other.size && modifiedMs == other.modifiedMs;
            }
        };

        FileStamp stampOf (const juce::File& file)
        {
            if (! file.existsAsFile())
                return {};
            return { file.getSize(), file.getLastModificationTime().toMilliseconds() };
        }
    }

    // ------------------------------------------------------------------ hashing

    std::optional<PcmLayout> readPcmLayout (juce::InputStream& in, juce::String& reason)
    {
        const auto fileSize = in.getTotalLength();
        const auto head = readAt (in, 0, 12);
        if (fileSize < 12 || head.getSize() < 12)
        {
            reason = "too short";
            return std::nullopt;
        }
        const auto magic = fourCc (head, 0);
        const auto form = fourCc (head, 8);
        if (magic == "RIFF" && form == "WAVE")
            return readWav (in, fileSize, reason);
        if (magic == "FORM" && (form == "AIFF" || form == "AIFC"))
            return readAiff (in, fileSize, form == "AIFC", reason);
        reason = magic == "RF64" || magic == "BW64" ? "rf64 not supported" : "not wav or aiff";
        return std::nullopt;
    }

    juce::String canonicalDescriptor (const PcmLayout& layout)
    {
        return "collabgod-pcm-v1 " + juce::String (layout.isFloat ? "float" : "int") + " " + juce::String (layout.bits)
               + " " + juce::String (layout.channels) + " " + javascriptNumber (layout.sampleRate) + "\n";
    }

    void Sha256::update (const void* data, size_t bytes)
    {
        const auto* from = static_cast<const juce::uint8*> (data);
        total += bytes;
        while (bytes > 0)
        {
            const auto take = juce::jmin (bytes, block.size() - filled);
            std::memcpy (block.data() + filled, from, take);
            filled += take;
            from += take;
            bytes -= take;
            if (filled == block.size())
            {
                compress();
                filled = 0;
            }
        }
    }

    juce::String Sha256::finish()
    {
        const auto bits = total * 8;
        const juce::uint8 one = 0x80;
        const juce::uint8 zero = 0;
        update (&one, 1);
        while (filled != 56)
            update (&zero, 1);
        std::array<juce::uint8, 8> length {};
        for (size_t i = 0; i < length.size(); ++i)
            length[i] = (juce::uint8) (bits >> (56 - 8 * i));
        update (length.data(), length.size());
        juce::String hex;
        for (const auto word : state)
            hex << juce::String::toHexString ((juce::int64) word).paddedLeft ('0', 8);
        return hex;
    }

    void Sha256::compress()
    {
        static constexpr std::array<juce::uint32, 64> k {
            0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
            0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
            0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
            0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
            0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
            0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
            0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
            0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
        };
        const auto rotr = [] (juce::uint32 x, int n) { return (x >> n) | (x << (32 - n)); };
        std::array<juce::uint32, 64> w {};
        for (size_t i = 0; i < 16; ++i)
            w[i] = juce::ByteOrder::bigEndianInt (block.data() + 4 * i);
        for (size_t i = 16; i < 64; ++i)
        {
            const auto s0 = rotr (w[i - 15], 7) ^ rotr (w[i - 15], 18) ^ (w[i - 15] >> 3);
            const auto s1 = rotr (w[i - 2], 17) ^ rotr (w[i - 2], 19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16] + s0 + w[i - 7] + s1;
        }
        auto [a, b, c, d, e, f, g, h] = state;
        for (size_t i = 0; i < 64; ++i)
        {
            const auto t1 = h + (rotr (e, 6) ^ rotr (e, 11) ^ rotr (e, 25)) + ((e & f) ^ (~e & g)) + k[i] + w[i];
            const auto t2 = (rotr (a, 2) ^ rotr (a, 13) ^ rotr (a, 22)) + ((a & b) ^ (a & c) ^ (b & c));
            h = g;
            g = f;
            f = e;
            e = d + t1;
            d = c;
            c = b;
            b = a;
            a = t1 + t2;
        }
        const std::array<juce::uint32, 8> add { a, b, c, d, e, f, g, h };
        for (size_t i = 0; i < state.size(); ++i)
            state[i] += add[i];
    }

    SampleHashes hashSample (const juce::File& file, const StopFlag* stop)
    {
        SampleHashes out;
        juce::FileInputStream in (file);
        if (! in.openedOk())
        {
            out.error = "cannot be read";
            return out;
        }
        // Only the chunk headers are read here; every byte is then read once, for both hashes.
        juce::String reason;
        const auto layout = readPcmLayout (in, reason);
        if (! in.setPosition (0))
        {
            out.error = "cannot be read";
            return out;
        }

        Sha256 whole;
        Sha256 audio;
        juce::int64 dataStart = 0;
        juce::int64 dataEnd = 0;
        size_t sampleBytes = 1;
        bool swap = false;
        bool flip8 = false;
        if (layout.has_value())
        {
            const auto descriptor = canonicalDescriptor (*layout).toStdString();
            audio.update (descriptor.data(), descriptor.size());
            dataStart = layout->dataOffset;
            dataEnd = layout->dataOffset + layout->dataLength;
            sampleBytes = (size_t) juce::jmax (1, layout->bits / 8);
            swap = layout->bigEndian && layout->bits > 8;
            flip8 = layout->unsigned8;
        }

        // A sample can be split between two reads: its first bytes wait here for the rest.
        std::vector<juce::uint8> pending;
        pending.reserve (sampleBytes);
        const auto feedAudio = [&] (juce::uint8* bytes, size_t count)
        {
            const auto take = [&] (juce::uint8* sample)
            {
                if (flip8)
                    sample[0] ^= 0x80;
                else if (swap)
                    std::reverse (sample, sample + sampleBytes);
                audio.update (sample, sampleBytes);
            };
            size_t i = 0;
            while (! pending.empty() && i < count)
            {
                pending.push_back (bytes[i++]);
                if (pending.size() == sampleBytes)
                {
                    take (pending.data());
                    pending.clear();
                }
            }
            for (; i + sampleBytes <= count; i += sampleBytes)
                take (bytes + i);
            pending.insert (pending.end(), bytes + i, bytes + count);
        };

        constexpr int chunk = 1 << 16;
        juce::HeapBlock<juce::uint8> buffer ((size_t) chunk);
        juce::int64 position = 0;
        for (;;)
        {
            if (stop != nullptr && stop->load())
            {
                out.stopped = true;
                out.error = "was not read: CollabGod is closing";
                return out;
            }
            const auto got = in.read (buffer.getData(), chunk);
            if (got <= 0)
                break;
            whole.update (buffer.getData(), (size_t) got);
            const auto from = juce::jmax (position, dataStart);
            const auto to = juce::jmin (position + got, dataEnd);
            if (from < to)
                feedAudio (buffer.getData() + (from - position), (size_t) (to - from));
            position += got;
        }
        out.fileHash = whole.finish();
        // A file that ended in the middle of a sample: the partial sample is left out, as the spike does.
        if (layout.has_value())
            out.audioHash = audio.finish();
        return out;
    }

    // ------------------------------------------------------------------ reading a sample

    SampleReading analyseSample (const juce::File& file, juce::AudioFormatManager& formats, const StopFlag* stop)
    {
        SampleReading out;
        auto& info = out.info;
        info.path = file.getFullPathName();
        info.name = file.getFileName();

        if (file.isDirectory())
        {
            out.error = "\"" + file.getFileName() + "\" is a folder; add the audio files in it instead";
            return out;
        }
        const auto before = stampOf (file);
        if (before.size < 0)
        {
            out.error = "\"" + file.getFileName() + "\" is not there any more";
            return out;
        }

        const auto hashes = hashSample (file, stop);
        if (hashes.error.isNotEmpty())
        {
            out.error = "\"" + file.getFileName() + "\" " + hashes.error;
            return out;
        }
        info.fileHash = hashes.fileHash;
        info.audioHash = hashes.audioHash;

        const std::unique_ptr<juce::AudioFormatReader> reader (formats.createReaderFor (file));
        if (reader == nullptr)
        {
            out.error = "\"" + file.getFileName() + "\" is not audio that CollabGod can play";
            return out;
        }
        if (reader->lengthInSamples <= 0 || reader->sampleRate <= 0 || reader->numChannels < 1)
        {
            out.error = "\"" + file.getFileName() + "\" holds no audio";
            return out;
        }
        info.format = reader->getFormatName();
        info.sampleRate = reader->sampleRate;
        info.channels = (int) reader->numChannels;
        info.frames = reader->lengthInSamples;

        // What the location table records must be what was hashed: a file changed meanwhile is read again.
        if (! (stampOf (file) == before))
        {
            out.error = "\"" + file.getFileName() + "\" changed while it was read; try again";
            return out;
        }
        info.size = before.size;
        info.modifiedMs = (double) before.modifiedMs;
        return out;
    }

    LengthReading readSampleLength (const juce::File& file, juce::AudioFormatManager& formats)
    {
        LengthReading out;
        if (! file.existsAsFile())
        {
            out.error = "\"" + file.getFileName() + "\" is not there any more";
            return out;
        }
        // The same reader the engine and `readPeaks` use, so the length is the one they play and draw.
        const std::unique_ptr<juce::AudioFormatReader> reader (formats.createReaderFor (file));
        if (reader == nullptr)
        {
            out.error = "\"" + file.getFileName() + "\" is not audio that CollabGod can play";
            return out;
        }
        if (reader->lengthInSamples <= 0 || reader->sampleRate <= 0)
        {
            out.error = "\"" + file.getFileName() + "\" holds no audio";
            return out;
        }
        out.length.sampleRate = reader->sampleRate;
        out.length.frames = reader->lengthInSamples;
        return out;
    }

    PeaksReading readPeaks (const juce::File& file, int framesPerPeak, juce::AudioFormatManager& formats,
                            const StopFlag* stop)
    {
        PeaksReading out;
        if (framesPerPeak < 1 || framesPerPeak > maxFramesPerPeak)
        {
            out.error = "framesPerPeak must be from 1 to " + juce::String (maxFramesPerPeak);
            return out;
        }
        const std::unique_ptr<juce::AudioFormatReader> reader (formats.createReaderFor (file));
        if (reader == nullptr)
        {
            out.error = "\"" + file.getFileName() + "\" cannot be read as audio";
            return out;
        }
        const auto frames = juce::jmax ((juce::int64) 0, reader->lengthInSamples);
        const auto channels = juce::jmax (1, (int) reader->numChannels);
        const auto count = juce::jmax ((juce::int64) 1, (frames + framesPerPeak - 1) / framesPerPeak);

        juce::MemoryBlock bytes ((size_t) count * 2);
        auto* data = static_cast<juce::uint8*> (bytes.getData());

        // Whole peaks per read, about 64k frames at a time.
        const auto peaksPerBlock = juce::jmax ((juce::int64) 1, (juce::int64) 65536 / framesPerPeak);
        const auto blockFrames = (int) (peaksPerBlock * framesPerPeak);
        juce::AudioBuffer<float> buffer (channels, blockFrames);

        for (juce::int64 first = 0; first < count; first += peaksPerBlock)
        {
            if (stop != nullptr && stop->load())
            {
                out.error = "\"" + file.getFileName() + "\" was not read: CollabGod is closing";
                return out;
            }
            const auto start = first * framesPerPeak;
            const auto n = (int) juce::jmin ((juce::int64) blockFrames, frames - start);
            if (n > 0)
                reader->read (&buffer, 0, n, start, true, true);
            for (juce::int64 p = first; p < juce::jmin (count, first + peaksPerBlock); ++p)
            {
                const auto from = (int) ((p - first) * framesPerPeak);
                const auto to = juce::jmin (n, from + framesPerPeak);
                auto low = std::numeric_limits<float>::infinity();
                auto high = -std::numeric_limits<float>::infinity();
                for (int c = 0; c < channels; ++c)
                {
                    const auto* samples = buffer.getReadPointer (c);
                    for (int i = from; i < to; ++i)
                    {
                        low = juce::jmin (low, samples[i]);
                        high = juce::jmax (high, samples[i]);
                    }
                }
                // No frames at all: peaks.ts gives the middle, as an infinite low and high clamp to it.
                data[p * 2] = (juce::uint8) quantise (std::isfinite (low) ? low : 0.0f, false);
                data[p * 2 + 1] = (juce::uint8) quantise (std::isfinite (high) ? high : 0.0f, true);
            }
        }

        out.peaks.sampleRate = reader->sampleRate;
        out.peaks.frames = frames;
        out.peaks.framesPerPeak = framesPerPeak;
        out.peaks.peaks = juce::Base64::toBase64 (bytes.getData(), bytes.getSize());
        return out;
    }

    // ------------------------------------------------------------------ dialogs

    AudioFileDialogs systemAudioFileDialogs()
    {
        auto current = std::make_shared<std::unique_ptr<juce::FileChooser>>();
        juce::AudioFormatManager formats;
        formats.registerBasicFormats();
        const auto wildcard = formats.getWildcardForAllFormats();
        return [current, wildcard] (const bridge::AudioFilesDialog& dialog,
                                    const std::function<void (bridge::AudioFiles)>& answer)
        {
            if (*current != nullptr)
            {
                answer ({});
                return;
            }
            *current = std::make_unique<juce::FileChooser> (
                dialog.title, juce::File::getSpecialLocation (juce::File::userMusicDirectory), wildcard, true);
            (*current)->launchAsync (juce::FileBrowserComponent::openMode | juce::FileBrowserComponent::canSelectFiles
                                         | juce::FileBrowserComponent::canSelectMultipleItems,
                                     [current, answer] (const juce::FileChooser& chooser)
                                     {
                                         bridge::AudioFiles files;
                                         for (const auto& file : chooser.getResults())
                                             if (file != juce::File())
                                                 files.paths.push_back (file.getFullPathName());
                                         juce::MessageManager::callAsync ([current] { current->reset(); });
                                         answer (files);
                                     });
        };
    }

    AudioFileDialogs fixedAudioFileDialogs (const juce::StringArray& files)
    {
        return [files] (const bridge::AudioFilesDialog&, const std::function<void (bridge::AudioFiles)>& answer)
        {
            bridge::AudioFiles picked;
            for (const auto& path : files)
                picked.paths.push_back (path);
            answer (picked);
        };
    }

    // ------------------------------------------------------------------ the host

    SampleHost::SampleHost (Background b, AudioFileDialogs d)
        : formatManager (std::make_shared<juce::AudioFormatManager>()),
          stopping (std::make_shared<StopFlag> (false)),
          background (std::move (b)),
          dialogs (std::move (d))
    {
        formatManager->registerBasicFormats();
    }

    SampleHost::~SampleHost()
    {
        // A file being read stops within one block, and those waiting are not read at all.
        stopping->store (true);
    }

    void SampleHost::analyseSample (const bridge::SamplePath& params, const bridge::Reply<bridge::SampleInfo>& reply)
    {
        // A relative path means nothing here, and juce::File would assert on it.
        if (! juce::File::isAbsolutePath (params.path))
        {
            reply.fail ("\"" + params.path + "\" is not a full path to a file");
            return;
        }
        auto reading = std::make_shared<SampleReading>();
        background ([file = juce::File (params.path), reading, formats = formatManager, stop = stopping]
                    { *reading = collabgod::analyseSample (file, *formats, stop.get()); },
                    [reading, reply]
                    {
                        if (reading->error.isNotEmpty())
                            reply.fail (reading->error);
                        else
                            reply (reading->info);
                    });
    }

    void SampleHost::sampleLength (const bridge::SamplePath& params, const bridge::Reply<bridge::SampleLength>& reply)
    {
        if (! juce::File::isAbsolutePath (params.path))
        {
            reply.fail ("\"" + params.path + "\" is not a full path to a file");
            return;
        }
        auto reading = std::make_shared<LengthReading>();
        background ([file = juce::File (params.path), reading, formats = formatManager]
                    { *reading = readSampleLength (file, *formats); },
                    [reading, reply]
                    {
                        if (reading->error.isNotEmpty())
                            reply.fail (reading->error);
                        else
                            reply (reading->length);
                    });
    }

    void SampleHost::samplePeaks (const bridge::PeaksRequest& params, const bridge::Reply<bridge::SamplePeaks>& reply)
    {
        if (! juce::File::isAbsolutePath (params.path))
        {
            reply.fail ("\"" + params.path + "\" is not a full path to a file");
            return;
        }
        auto reading = std::make_shared<PeaksReading>();
        // Clamped here too: the int below must not wrap.
        const auto every = (int) juce::jlimit (0.0, (double) maxFramesPerPeak + 1, (double) params.framesPerPeak);
        background ([file = juce::File (params.path), every, reading, formats = formatManager, stop = stopping]
                    { *reading = readPeaks (file, every, *formats, stop.get()); },
                    [reading, reply]
                    {
                        if (reading->error.isNotEmpty())
                            reply.fail (reading->error);
                        else
                            reply (reading->peaks);
                    });
    }

    void SampleHost::chooseAudioFiles (const bridge::AudioFilesDialog& params,
                                       const bridge::Reply<bridge::AudioFiles>& reply)
    {
        dialogs (params, [reply] (const bridge::AudioFiles& files) { reply (files); });
    }
}
