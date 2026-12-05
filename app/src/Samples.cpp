// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Reading the audio files a person adds (#32): the file hash that is a sample's identity, the
// PCM audio hash beside it (ADR-0008), what the engine will play, and the finest level of its
// waveform. The audio hash is a port of the sample-index spike's (spikes/sample-index/src/pcm.ts
// and hash.ts); `--sample-test` checks that both give the same hashes for the files in
// app/test/samples.

#include "Samples.h"

#include <cmath>
#include <cstring>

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

        juce::String fourCc (const juce::MemoryBlock& b, size_t at)
        {
            return juce::String (static_cast<const char*> (b.getData()) + at, 4);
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

        /** The descriptor, then the samples converted to little-endian signed, as one stream. */
        class CanonicalPcmStream final : public juce::InputStream
        {
        public:
            CanonicalPcmStream (const juce::File& file, const PcmLayout& layout)
                : source (file),
                  prefix (canonicalDescriptor (layout).toStdString()),
                  remaining (layout.dataLength),
                  sampleBytes (layout.bits / 8),
                  swap (layout.bigEndian && layout.bits > 8),
                  flip8 (layout.unsigned8),
                  buffer ((size_t) chunk)
            {
                ok = source.openedOk() && source.setPosition (layout.dataOffset);
            }

            bool openedOk() const { return ok; }

            juce::int64 getTotalLength() override { return -1; }
            bool isExhausted() override { return prefixAt >= prefix.size() && at >= ready && remaining <= 0; }
            juce::int64 getPosition() override { return position; }
            bool setPosition (juce::int64) override { return false; }

            int read (void* destination, int bytes) override
            {
                auto* out = static_cast<char*> (destination);
                int written = 0;
                while (written < bytes)
                {
                    if (prefixAt < prefix.size())
                    {
                        const auto n = (int) juce::jmin ((size_t) (bytes - written), prefix.size() - prefixAt);
                        std::memcpy (out + written, prefix.data() + prefixAt, (size_t) n);
                        prefixAt += (size_t) n;
                        written += n;
                        continue;
                    }
                    if (at >= ready && ! refill())
                        break;
                    const auto n = juce::jmin (bytes - written, ready - at);
                    std::memcpy (out + written, buffer.getData() + at, (size_t) n);
                    at += n;
                    written += n;
                }
                position += written;
                return written;
            }

        private:
            bool refill()
            {
                if (remaining <= 0 || ! ok)
                    return false;
                // Whole samples only, so a sample is never split between two refills.
                const auto want =
                    (int) juce::jmin ((juce::int64) (chunk - chunk % juce::jmax (1, sampleBytes)), remaining);
                auto got = source.read (buffer.getData(), want);
                got -= got % juce::jmax (1, sampleBytes);
                if (got <= 0)
                {
                    remaining = 0; // the file shrank while it was read
                    return false;
                }
                remaining -= got;
                auto* bytes = buffer.getData();
                if (flip8)
                    for (int i = 0; i < got; ++i)
                        bytes[i] ^= 0x80;
                else if (swap)
                    for (int i = 0; i < got; i += sampleBytes)
                        std::reverse (bytes + i, bytes + i + sampleBytes);
                at = 0;
                ready = got;
                return true;
            }

            static constexpr int chunk = 1 << 16;

            juce::FileInputStream source;
            const std::string prefix;
            size_t prefixAt = 0;
            juce::int64 remaining;
            const int sampleBytes;
            const bool swap;
            const bool flip8;
            bool ok = false;
            juce::HeapBlock<juce::uint8> buffer;
            int at = 0;
            int ready = 0;
            juce::int64 position = 0;
        };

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

    juce::String fileSha256 (const juce::File& file)
    {
        juce::FileInputStream raw (file);
        if (! raw.openedOk())
            return {};
        juce::BufferedInputStream in (raw, 1 << 16);
        return juce::SHA256 (in).toHexString();
    }

    juce::String audioSha256 (const juce::File& file, const PcmLayout& layout)
    {
        CanonicalPcmStream in (file, layout);
        if (! in.openedOk())
            return {};
        return juce::SHA256 (in).toHexString();
    }

    // ------------------------------------------------------------------ reading a sample

    SampleReading analyseSample (const juce::File& file, juce::AudioFormatManager& formats)
    {
        SampleReading out;
        auto& info = out.info;
        info.path = file.getFullPathName();
        info.name = file.getFileName();

        const auto before = stampOf (file);
        if (before.size < 0)
        {
            out.error = "\"" + file.getFileName() + "\" is not there any more";
            return out;
        }

        info.fileHash = fileSha256 (file);
        if (info.fileHash.isEmpty())
        {
            out.error = "\"" + file.getFileName() + "\" cannot be read";
            return out;
        }

        {
            juce::FileInputStream in (file);
            juce::String reason;
            if (in.openedOk())
                if (const auto layout = readPcmLayout (in, reason))
                    info.audioHash = audioSha256 (file, *layout);
        }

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

    PeaksReading readPeaks (const juce::File& file, int framesPerPeak, juce::AudioFormatManager& formats)
    {
        PeaksReading out;
        if (framesPerPeak < 1)
        {
            out.error = "framesPerPeak must be 1 or more";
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
          background (std::move (b)),
          dialogs (std::move (d))
    {
        formatManager->registerBasicFormats();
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
        background ([file = juce::File (params.path), reading, formats = formatManager]
                    { *reading = collabgod::analyseSample (file, *formats); },
                    [reading, reply]
                    {
                        if (reading->error.isNotEmpty())
                            reply.fail (reading->error);
                        else
                            reply (reading->info);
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
        background ([file = juce::File (params.path), every = (int) params.framesPerPeak, reading,
                     formats = formatManager] { *reading = readPeaks (file, every, *formats); },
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
