// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later
//
// `CollabGod --sample-test`, run by ctest. No window and no audio device.
//
// The files in app/test/samples are small WAV, AIFF and AIFF-C files of the same tone in
// different containers, bit depths and byte orders: one with a metadata chunk, one with a chunk
// of odd size, one WAVE_FORMAT_EXTENSIBLE, one AIFF-C of floats named .aif, one AIFF-C named .aifc
// (#196: JUCE chooses a format by the extension, and cmake/JucePatches.cmake adds .aifc), one AIFF
// whose sound data starts at an offset, one cut short in the middle of a sample, and one that is
// not audio. They were written with the sample-index spike's writers
// (spikes/sample-index/src/writers.ts); tone-16-sowt.aif and tone-16.aifc also end their COMM
// chunk with the compression's name, as tools that write AIFF-C do and that writer does not (empty,
// and "not compressed"). `expected.json` beside them holds the hashes the sample-index spike gives them
// (ADR-0008); the app must give the same, so a sample hashed here has the identity the spike's
// rules were measured with, and the same audio in two containers shares an audio hash.

#include "BridgeHost.h"
#include "Samples.h"

#include <iostream>

namespace collabgod
{
    namespace
    {
        struct Results
        {
            int passed = 0;
            int failed = 0;

            bool expect (bool condition, const juce::String& what)
            {
                if (condition)
                    ++passed;
                else
                {
                    ++failed;
                    std::cout << "FAIL " << what << std::endl;
                }
                return condition;
            }
        };

        const juce::File examples { COLLABGOD_SAMPLE_EXAMPLES_DIR };

        void hashesMatchTheSpike (Results& results, juce::AudioFormatManager& formats)
        {
            const auto expected = juce::JSON::parse (examples.getChildFile ("expected.json"));
            const auto* files = expected["files"].getArray();
            if (! results.expect (files != nullptr && files->size() >= 15, "expected.json lists the example files"))
                return;

            for (const auto& entry : *files)
            {
                const auto name = entry["file"].toString();
                const auto file = examples.getChildFile (name);
                const auto hashes = hashSample (file);
                results.expect (hashes.error.isEmpty(), name + ": hashed: " + hashes.error);
                results.expect (hashes.fileHash == entry["fileHash"].toString(), name + ": file hash as the spike's");
                results.expect (hashes.fileHash == juce::SHA256 (file).toHexString(), name + ": file hash as JUCE's");
                results.expect (hashes.audioHash == entry["audioHash"].toString(),
                                name + ": audio hash " + hashes.audioHash + " as the spike's "
                                    + entry["audioHash"].toString());

                const auto reading = analyseSample (file, formats);
                const auto length = readSampleLength (file, formats);
                if (name.endsWith (".txt"))
                {
                    results.expect (reading.error.contains ("not audio"),
                                    name + ": refused as not audio, with the reason: " + reading.error);
                    results.expect (length.error.contains ("not audio"),
                                    name + ": its length is refused too: " + length.error);
                    continue;
                }
                // Hashed as the spike does, but JUCE's reader, and so the engine, finds no audio in it.
                if (name.endsWith ("-truncated.wav"))
                {
                    results.expect (reading.error.contains ("holds no audio"),
                                    name + ": refused, since it cannot be played: " + reading.error);
                    results.expect (length.error.contains ("holds no audio"),
                                    name + ": and has no length: " + length.error);
                    continue;
                }
                // Read from the format alone, the length is the one the whole read finds (#195).
                results.expect (length.error.isEmpty() && length.length.frames == reading.info.frames
                                    && juce::exactlyEqual (length.length.sampleRate, reading.info.sampleRate),
                                name + ": readSampleLength gives " + juce::String (length.length.frames) + " frames at "
                                    + juce::String (length.length.sampleRate)
                                    + ", as analyseSample does: " + length.error);
                results.expect (reading.error.isEmpty(), name + ": analysed: " + reading.error);
                results.expect (reading.info.fileHash == entry["fileHash"].toString()
                                    && reading.info.audioHash == entry["audioHash"].toString(),
                                name + ": analyseSample gives both hashes");
                results.expect (reading.info.name == name && reading.info.path == file.getFullPathName(),
                                name + ": with its name and path");
                results.expect (reading.info.size == file.getSize()
                                    && juce::exactlyEqual (reading.info.modifiedMs,
                                                           (double) file.getLastModificationTime().toMilliseconds()),
                                name + ": and the size and time it was read at, for the sample location table");
                results.expect (reading.info.frames == 100 && juce::exactlyEqual (reading.info.sampleRate, 44100.0),
                                name + ": 100 frames at 44.1 kHz, read " + juce::String (reading.info.frames) + " at "
                                    + juce::String (reading.info.sampleRate));
                results.expect (reading.info.channels == (name.contains ("stereo") ? 2 : 1), name + ": channels");
                results.expect (reading.info.format.isNotEmpty(), name + ": names its format");
                if (name.containsIgnoreCase (".aif"))
                    results.expect (reading.info.format == juce::AiffAudioFormat().getFormatName(),
                                    name + ": read by JUCE's AIFF reader, as " + reading.info.format);
            }

            // The file dialog offers what the app reads.
            const auto offered = juce::StringArray::fromTokens (formats.getWildcardForAllFormats(), ";", "");
            for (const auto* extension : { "*.wav", "*.aif", "*.aiff", "*.aifc" })
                results.expect (offered.contains (extension), "the file dialog offers " + juce::String (extension));

            // A Debug build asserts when a manager is given two formats of one name.
            juce::StringArray names;
            for (const auto* format : formats)
                names.add (format->getFormatName());
            const auto count = names.size();
            names.removeDuplicates (false);
            results.expect (names.size() == count,
                            "every format the app registers has a name of its own: " + names.joinIntoString (", "));

            // JUCE's own AIFF format claims .aifc, through the patch in cmake/JucePatches.cmake (#196).
            const auto* aiff = formats.findFormatForFileExtension (".aifc");
            results.expect (dynamic_cast<const juce::AiffAudioFormat*> (aiff) != nullptr
                                && formats.findFormatForFileExtension (".AIFC") == aiff,
                            "JUCE's AIFF format claims .aifc files: is the JUCE patch applied?");

            results.expect (canonicalDescriptor (PcmLayout { false, 16, 2, 44100.0 })
                                    == "collabgod-pcm-v1 int 16 2 44100\n"
                                && canonicalDescriptor (PcmLayout { true, 32, 1, 22050.5 })
                                       == "collabgod-pcm-v1 float 32 1 22050.5\n",
                            "the descriptor writes the rate as JavaScript does");
        }

        juce::MemoryBlock decodeBase64 (const juce::String& text)
        {
            juce::MemoryOutputStream out;
            juce::Base64::convertFromBase64 (out, text);
            return out.getMemoryBlock();
        }

        void peaks (Results& results, juce::AudioFormatManager& formats)
        {
            for (const auto* name : { "tone-16.wav", "tone-24-stereo.aiff", "tone-float.wav", "tone-16.aifc" })
            {
                const auto reading = readPeaks (examples.getChildFile (name), 16, formats);
                if (! results.expect (reading.error.isEmpty(), juce::String (name) + ": peaks read: " + reading.error))
                    continue;
                const auto bytes = decodeBase64 (reading.peaks.peaks);
                results.expect (bytes.getSize() == size_t { 14 } && reading.peaks.frames == 100
                                    && reading.peaks.framesPerPeak == 16,
                                juce::String (name) + ": 100 frames give 7 peaks of 16, the last short");
                int lowest = 255;
                int highest = 0;
                bool ordered = true;
                for (size_t i = 0; i + 1 < bytes.getSize(); i += 2)
                {
                    lowest = juce::jmin (lowest, (int) (juce::uint8) bytes[i]);
                    highest = juce::jmax (highest, (int) (juce::uint8) bytes[i + 1]);
                    ordered = ordered && (juce::uint8) bytes[i] <= (juce::uint8) bytes[i + 1];
                }
                // A tone at half scale: about 64 and 191 as bytes, never past them by more than rounding.
                results.expect (ordered && lowest >= 62 && lowest <= 65 && highest >= 190 && highest <= 193,
                                juce::String (name) + ": peaks span the tone, low " + juce::String (lowest) + ", high "
                                    + juce::String (highest));
            }
            results.expect (readPeaks (examples.getChildFile ("not-audio.txt"), 256, formats).error.isNotEmpty(),
                            "peaks of a file that is not audio are refused");
            results.expect (readPeaks (examples.getChildFile ("tone-16.wav"), 0, formats).error.isNotEmpty(),
                            "and peaks of no frames each");
            results.expect (
                readPeaks (examples.getChildFile ("tone-16.wav"), maxFramesPerPeak + 1, formats).error.isNotEmpty(),
                "and peaks of too many frames each");
            results.expect (
                readPeaks (examples.getChildFile ("tone-16.wav"), maxFramesPerPeak, formats).error.isEmpty(),
                "but not of the most");
        }

        void hashing (Results& results, juce::AudioFormatManager& formats)
        {
            // The incremental SHA-256 against JUCE's, over lengths around its 64-byte blocks, fed in
            // pieces of different sizes.
            juce::Random random (32);
            bool same = true;
            juce::String first;
            for (const auto length : { 0, 1, 3, 55, 56, 57, 63, 64, 65, 119, 120, 128, 1000, 200001 })
            {
                juce::MemoryBlock data ((size_t) length);
                random.fillBitsRandomly (data.getData(), data.getSize());
                for (const size_t piece : { size_t { 1 }, size_t { 7 }, size_t { 64 }, size_t { 1 } << 20 })
                {
                    Sha256 sha;
                    for (size_t at = 0; at < data.getSize(); at += piece)
                        sha.update (static_cast<const char*> (data.getData()) + at,
                                    juce::jmin (piece, data.getSize() - at));
                    const auto ours = sha.finish();
                    const auto theirs = juce::SHA256 (data).toHexString();
                    if (ours != theirs && first.isEmpty())
                        first = juce::String (length) + " bytes in pieces of " + juce::String ((juce::int64) piece)
                                + ": " + ours + ", JUCE " + theirs;
                    same = same && ours == theirs;
                }
            }
            results.expect (same, "SHA-256 fed in pieces is JUCE's SHA-256" + (first.isEmpty() ? "" : ": " + first));

            // Closing: a file being hashed or read for peaks stops, with a reason.
            const StopFlag stop { true };
            const auto tone = examples.getChildFile ("tone-16.wav");
            const auto stopped = hashSample (tone, &stop);
            results.expect (stopped.stopped && stopped.fileHash.isEmpty() && stopped.error.contains ("closing"),
                            "hashing stops when told to: " + stopped.error);
            results.expect (analyseSample (tone, formats, &stop).error.contains ("closing"),
                            "and analysing gives the reason");
            results.expect (readPeaks (tone, 16, formats, &stop).error.contains ("closing"),
                            "and so does reading peaks");

            // A folder dropped or picked is not a file that is gone.
            const auto folder = analyseSample (examples, formats);
            results.expect (folder.error.contains ("is a folder"), "a folder is refused as one: " + folder.error);

            // A file that starts with bytes that are not ASCII, as an MP3 does, is not WAV or AIFF.
            const juce::uint8 mp3[] = { 0xff, 0xfb, 0x90, 0x64, 0x00, 0x00, 0x00, 0x00, 0xc4, 0xe9, 0x80, 0x81 };
            juce::MemoryInputStream in (mp3, sizeof (mp3), false);
            juce::String reason;
            results.expect (! readPcmLayout (in, reason).has_value() && reason == "not wav or aiff",
                            "a file with ids that are not ASCII is not WAV or AIFF: " + reason);
        }

        juce::var call (BridgeHost& host, const juce::String& name, const juce::String& json = {})
        {
            juce::Array<juce::var> args;
            if (json.isNotEmpty())
                args.add (juce::JSON::parse (json));
            juce::var answer;
            bridge::dispatch (host, name, args, [&answer] (const juce::var& a) { answer = a; });
            return answer;
        }

        void throughTheBridge (Results& results)
        {
            const auto tone = examples.getChildFile ("tone-16.wav").getFullPathName();
            SampleHost samples (immediately(), fixedAudioFileDialogs ({ tone }));
            BridgeHost host ({});
            const auto quoted = [] (const juce::String& text) { return juce::JSON::toString (text); };

            results.expect (
                ! static_cast<bool> (call (host, "analyseSample", "{\"path\":" + quoted (tone) + "}")["ok"]),
                "without a sample host, sample functions are refused");
            host.setSamples (&samples);

            const auto picked = call (host, "chooseAudioFiles", R"({"title":"Import audio"})");
            results.expect (picked["result"]["paths"][0].toString() == tone,
                            "chooseAudioFiles answers with the files picked");

            const auto analysed = call (host, "analyseSample", "{\"path\":" + quoted (tone) + "}");
            results.expect (static_cast<bool> (analysed["ok"])
                                && analysed["result"]["fileHash"].toString().length() == 64
                                && analysed["result"]["name"].toString() == "tone-16.wav",
                            "analyseSample answers through the bridge: " + juce::JSON::toString (analysed, true));
            const auto relative = call (host, "analyseSample", R"({"path":"tone-16.wav"})");
            results.expect (! static_cast<bool> (relative["ok"]) && relative["error"].toString().contains ("full path"),
                            "a path that is not a full one is refused");
            const auto missing =
                call (host, "analyseSample",
                      "{\"path\":" + quoted (examples.getChildFile ("gone.wav").getFullPathName()) + "}");
            results.expect (! static_cast<bool> (missing["ok"]) && missing["error"].toString().contains ("not there"),
                            "and a file that is not there: " + missing["error"].toString());

            // The app's own sample host reads `.aifc` (#196), as the bridge's callers see it.
            const auto aifc = examples.getChildFile ("tone-16.aifc").getFullPathName();
            const auto analysedAifc = call (host, "analyseSample", "{\"path\":" + quoted (aifc) + "}");
            results.expect (static_cast<bool> (analysedAifc["ok"]) && (int) analysedAifc["result"]["frames"] == 100
                                && analysedAifc["result"]["name"].toString() == "tone-16.aifc",
                            "analyseSample reads a .aifc file: " + juce::JSON::toString (analysedAifc, true));
            const auto aifcPeaks = call (host, "samplePeaks", "{\"path\":" + quoted (aifc) + ",\"framesPerPeak\":256}");
            results.expect (static_cast<bool> (aifcPeaks["ok"]) && (int) aifcPeaks["result"]["frames"] == 100,
                            "and its peaks");

            const auto length = call (host, "sampleLength", "{\"path\":" + quoted (tone) + "}");
            results.expect (static_cast<bool> (length["ok"]) && (int) length["result"]["frames"] == 100
                                && juce::exactlyEqual ((double) length["result"]["sampleRate"], 44100.0),
                            "sampleLength answers through the bridge: " + juce::JSON::toString (length, true));
            const auto lengthOfAifc = call (host, "sampleLength", "{\"path\":" + quoted (aifc) + "}");
            results.expect (static_cast<bool> (lengthOfAifc["ok"]) && (int) lengthOfAifc["result"]["frames"] == 100,
                            "and for a .aifc file: " + juce::JSON::toString (lengthOfAifc, true));
            const auto lengthOfRelative = call (host, "sampleLength", R"({"path":"tone-16.wav"})");
            results.expect (! static_cast<bool> (lengthOfRelative["ok"])
                                && lengthOfRelative["error"].toString().contains ("full path"),
                            "sampleLength refuses a path that is not a full one");
            const auto lengthOfMissing =
                call (host, "sampleLength",
                      "{\"path\":" + quoted (examples.getChildFile ("gone.wav").getFullPathName()) + "}");
            results.expect (! static_cast<bool> (lengthOfMissing["ok"])
                                && lengthOfMissing["error"].toString().contains ("not there"),
                            "and a file that is not there: " + lengthOfMissing["error"].toString());

            const auto peaks = call (host, "samplePeaks", "{\"path\":" + quoted (tone) + ",\"framesPerPeak\":256}");
            results.expect (static_cast<bool> (peaks["ok"]) && (int) peaks["result"]["frames"] == 100
                                && decodeBase64 (peaks["result"]["peaks"].toString()).getSize() == 2,
                            "samplePeaks answers through the bridge");

            const auto dropped = call (host, "droppedFiles", "{\"files\":[" + quoted (tone) + ",\"not/a/full/path\"]}");
            results.expect (dropped["result"]["paths"].size() == 1 && dropped["result"]["paths"][0].toString() == tone,
                            "droppedFiles answers with the full paths the web view filled in, and nothing else");
        }
    }

    int runSampleTests()
    {
        Results results;
        juce::AudioFormatManager formats;
        formats.registerBasicFormats();

        hashesMatchTheSpike (results, formats);
        peaks (results, formats);
        hashing (results, formats);
        throughTheBridge (results);

        std::cout << (results.failed == 0 ? "PASS" : "FAIL") << " sample tests: " << results.passed << " passed, "
                  << results.failed << " failed" << std::endl;
        return results.failed == 0 ? 0 : 1;
    }
}
