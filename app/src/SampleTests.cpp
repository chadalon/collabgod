// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later
//
// `CollabGod --sample-test`, run by ctest. No window and no audio device.
//
// The files in app/test/samples are small WAV, AIFF and AIFF-C files of the same tone in
// different containers, bit depths and byte orders, one with a metadata chunk, and one that is
// not audio. `expected.json` beside them holds the hashes the sample-index spike gives them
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
            if (! results.expect (files != nullptr && files->size() >= 8, "expected.json lists the example files"))
                return;

            for (const auto& entry : *files)
            {
                const auto name = entry["file"].toString();
                const auto file = examples.getChildFile (name);
                results.expect (fileSha256 (file) == entry["fileHash"].toString(), name + ": file hash as the spike's");

                juce::FileInputStream in (file);
                juce::String reason;
                const auto layout = readPcmLayout (in, reason);
                const auto audioHash = layout.has_value() ? audioSha256 (file, *layout) : juce::String();
                results.expect (audioHash == entry["audioHash"].toString(),
                                name + ": audio hash " + audioHash + " as the spike's " + entry["audioHash"].toString()
                                    + (reason.isEmpty() ? "" : " (" + reason + ")"));

                const auto reading = analyseSample (file, formats);
                if (name.endsWith (".txt"))
                {
                    results.expect (reading.error.contains ("not audio"),
                                    name + ": refused as not audio, with the reason: " + reading.error);
                    continue;
                }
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
            }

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
            for (const auto* name : { "tone-16.wav", "tone-24-stereo.aiff", "tone-float.wav" })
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
        throughTheBridge (results);

        std::cout << (results.failed == 0 ? "PASS" : "FAIL") << " sample tests: " << results.passed << " passed, "
                  << results.failed << " failed" << std::endl;
        return results.failed == 0 ? 0 : 1;
    }
}
