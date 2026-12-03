// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later

#include "Memberships.h"

#include <algorithm>
#include <stdexcept>

#if JUCE_WINDOWS
# ifndef NOMINMAX
#  define NOMINMAX
# endif
# include <windows.h>

// After windows.h, which defines the types bcrypt.h uses; a separate block so sorting keeps it there.
# include <bcrypt.h>
#else
# include <unistd.h>
# if JUCE_MAC
#  include <sys/random.h>
# endif
#endif

namespace collabgod
{
    juce::MemoryBlock secureRandomBytes (size_t count)
    {
        juce::MemoryBlock bytes (count, false);
        auto* data = static_cast<unsigned char*> (bytes.getData());

#if JUCE_WINDOWS
        if (! BCRYPT_SUCCESS (BCryptGenRandom (nullptr, data, (ULONG) count, BCRYPT_USE_SYSTEM_PREFERRED_RNG)))
            throw std::runtime_error ("the system's random source refused");
#else
        // getentropy gives at most 256 bytes a call.
        for (size_t done = 0; done < count;)
        {
            const auto chunk = std::min<size_t> (count - done, 256);
            if (getentropy (data + done, chunk) != 0)
                throw std::runtime_error ("the system's random source refused");
            done += chunk;
        }
#endif
        return bytes;
    }

    juce::String randomId (const juce::String& prefix, size_t bytes)
    {
        const auto random = secureRandomBytes (bytes);
        return prefix + juce::String::toHexString (random.getData(), (int) random.getSize(), 0);
    }

    juce::String sha256Hex (const juce::MemoryBlock& bytes)
    {
        return juce::SHA256 (bytes).toHexString();
    }

    namespace
    {
        bool isHex (const juce::String& text, int length)
        {
            return text.length() == length && text.containsOnly ("0123456789abcdef");
        }

        /** Reads the table, or says why it cannot. Entries that do not make sense are left out. */
        juce::Result readTable (const juce::var& json, std::map<juce::String, std::vector<Memberships::Entry>>& out,
                                bool& newer)
        {
            newer = false;
            if (json["format"].toString() != Memberships::format)
                return juce::Result::fail ("it is not a membership table");
            if (! json["version"].isInt() || static_cast<int> (json["version"]) != Memberships::version)
            {
                newer = json["version"].isInt() && static_cast<int> (json["version"]) > Memberships::version;
                return juce::Result::fail ("it is version " + json["version"].toString() + ", not "
                                           + juce::String (Memberships::version));
            }

            const auto* projects = json["projects"].getDynamicObject();
            if (projects == nullptr)
                return juce::Result::fail ("it has no projects");

            for (const auto& project : projects->getProperties())
            {
                const auto* list = project.value.getArray();
                if (list == nullptr)
                    continue;
                for (const auto& item : *list)
                {
                    const auto memberId = item["memberId"].toString();
                    const auto secret = item["secret"].toString();
                    if (memberId.isNotEmpty() && isHex (secret, 64))
                        out[project.name.toString()].push_back ({ memberId, secret });
                }
            }
            return juce::Result::ok();
        }
    }

    Memberships::Memberships (const juce::File& folder, juce::String& problem) : path (folder.getChildFile (fileName))
    {
        problem = {};
        if (! path.existsAsFile())
            return;

        const auto json = juce::JSON::parse (path.loadFileAsString());
        bool newer = false;
        const auto read = readTable (json, projects, newer);
        if (read.wasOk())
            return;

        projects.clear();
        problem = path.getFullPathName() + " cannot be read: " + read.getErrorMessage() + ". ";

        // A newer app's table stays where that app looks for it, and this one writes nothing over it.
        if (newer)
        {
            refusal = "the membership table was written by a newer version of CollabGod";
            problem += "It was written by a newer version of CollabGod, so it is left as it is and this "
                       "install cannot join projects until that version is used again.";
            return;
        }

        // Anything else is moved aside before the first write could replace it: it holds secrets.
        const auto stamp = juce::Time::getCurrentTime().formatted ("%Y%m%d-%H%M%S");
        const auto aside = folder.getChildFile ("memberships.unreadable-" + stamp + ".json").getNonexistentSibling();
        if (path.moveFileTo (aside))
        {
            problem += "It was kept as " + aside.getFullPathName()
                       + ", and this install starts as a new member of every project.";
            return;
        }
        refusal = "the membership table cannot be read, and cannot be moved aside to start a new one";
        problem += "It could not be moved aside either, so this install cannot join projects.";
    }

    std::optional<Memberships::Entry> Memberships::find (const juce::String& projectId,
                                                         const juce::StringArray& memberIds) const
    {
        const auto found = projects.find (projectId);
        if (found == projects.end())
            return std::nullopt;

        // The newest first: after drifting copies, the one this install made last is likeliest.
        const auto& list = found->second;
        const auto it = std::find_if (list.rbegin(), list.rend(),
                                      [&] (const Entry& entry) { return memberIds.contains (entry.memberId); });
        if (it == list.rend())
            return std::nullopt;
        return *it;
    }

    Memberships::Entry Memberships::add (const juce::String& projectId)
    {
        // 128 random bits for the id, which only has to be unique, and 256 for the secret.
        Entry entry { randomId ("m-", 16), randomId ({}, 32) };
        projects[projectId].push_back (entry);
        return entry;
    }

    void Memberships::remove (const juce::String& projectId, const juce::String& memberId)
    {
        const auto found = projects.find (projectId);
        if (found == projects.end())
            return;
        auto& list = found->second;
        list.erase (std::remove_if (list.begin(), list.end(), [&] (const Entry& e) { return e.memberId == memberId; }),
                    list.end());
        if (list.empty())
            projects.erase (found);
    }

    std::vector<Memberships::Entry> Memberships::share (const juce::String& from, const juce::String& to)
    {
        const auto found = projects.find (from);
        if (found == projects.end() || from == to)
            return {};

        const auto entries = found->second;
        auto& list = projects[to];
        std::vector<Entry> added;
        for (const auto& entry : entries)
            if (std::find (list.begin(), list.end(), entry) == list.end())
            {
                list.push_back (entry);
                added.push_back (entry);
            }
        return added;
    }

    juce::String Memberships::verifierOf (const Entry& entry)
    {
        juce::MemoryBlock secret;
        secret.loadFromHexString (entry.secret);
        return sha256Hex (secret);
    }

    juce::String Memberships::text() const
    {
        // Written by hand, one project a line, so the same table gives the same text.
        juce::String out;
        out << "{\"format\":" << juce::JSON::toString (format) << ",\"version\":" << version << ",\"projects\":{";
        bool first = true;
        for (const auto& [projectId, entries] : projects)
        {
            out << (first ? "\n" : ",\n") << juce::JSON::toString (projectId) << ":[";
            first = false;
            const char* separator = "";
            for (const auto& entry : entries)
            {
                out << separator << "{\"memberId\":" << juce::JSON::toString (entry.memberId)
                    << ",\"secret\":" << juce::JSON::toString (entry.secret) << "}";
                separator = ",";
            }
            out << "]";
        }
        out << "\n}}\n";
        return out;
    }
}
