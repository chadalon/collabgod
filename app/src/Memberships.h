// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later

#pragma once

#include <JuceHeader.h>

#include <map>
#include <optional>
#include <vector>

namespace collabgod
{
    /** `count` bytes from the operating system's random source, which is fit for secrets:
        BCryptGenRandom on Windows, getentropy elsewhere. Throws if the system refuses. */
    juce::MemoryBlock secureRandomBytes (size_t count);

    /** `bytes` random bytes from `secureRandomBytes`, as lowercase hex, after `prefix`. */
    juce::String randomId (const juce::String& prefix, size_t bytes);

    /** SHA-256 of `bytes`, as 64 lowercase hex digits. */
    juce::String sha256Hex (const juce::MemoryBlock& bytes);

    /**
        Which member this install is in each project, and that member's secret (ADR-0006,
        ADR-0017, #161). Kept in the app's data folder as `memberships.json`, written
        atomically, and never in a project: a project holds only the secret's verifier.

        A project id can list more than one member of this install: copies of a project that
        drifted apart, or a project this install joined again after losing its table. Opening a
        project picks the one its member list holds.

        A table that is missing or cannot be read is treated as empty, and the install comes back
        to its projects as a new member, as it does to anyone else's. One that cannot be read is
        never written over: it is moved aside first, so its secrets can still be recovered by hand,
        and one from a newer version of the app is left where it is and the table refuses writes.

        Changes are made in memory, on the message thread; `text()` is what to write, and the
        caller writes it to `file()` off the message thread.
    */
    class Memberships
    {
    public:
        struct Entry
        {
            juce::String memberId;
            /** 32 random bytes as hex. The verifier is the SHA-256 of those bytes. */
            juce::String secret;

            bool operator== (const Entry&) const = default;
        };

        /** Reads the table in `folder`, or starts an empty one. `problem` says why a file there could
            not be read, for the log; it is empty if all was well. */
        Memberships (const juce::File& folder, juce::String& problem);

        juce::File file() const { return path; }

        /** This install's member among `memberIds`, if it is one of them. */
        std::optional<Entry> find (const juce::String& projectId, const juce::StringArray& memberIds) const;

        /** A new member of `projectId`, with a new random id and secret, added to the table. */
        Entry add (const juce::String& projectId);

        /** Takes out an entry `add` made, when it could not be written. */
        void remove (const juce::String& projectId, const juce::String& memberId);

        /** Every member `from` has, added to `to`: a project saved as a new one. Returns the entries it
            added, which `remove` takes out again; none if `from` has none or `to` had them all. */
        std::vector<Entry> share (const juce::String& from, const juce::String& to);

        /** Why the table must not be written, or empty if it may be. */
        const juce::String& refusesWrites() const { return refusal; }

        /** The SHA-256 verifier of an entry's secret (ADR-0017, decision 3). */
        static juce::String verifierOf (const Entry&);

        /** The whole table as the text of its file. The same table always gives the same text. */
        juce::String text() const;

        static constexpr const char* fileName = "memberships.json";
        static constexpr const char* format = "collabgod.memberships";
        static constexpr int version = 1;

    private:
        juce::File path;
        juce::String refusal;
        std::map<juce::String, std::vector<Entry>> projects;
    };
}
