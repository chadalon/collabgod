// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later
//
// `CollabGod --project-file-test`, run by ctest. No window and no audio device.
//
// The crash test is the one that matters: a second copy of this program saves one file
// over and over, a whole new generation each time, and is killed at a random moment, as a
// crash would stop it. After every kill the file must hold one whole generation. A kill
// cannot test a power cut; that is what the flushes in ProjectFile.cpp are for. Each save
// keeps the file it replaces as a backup (#161), so after every kill there must also be a
// whole backup, or none yet: never a damaged one.
//
// Also here: saving a project with its backup and the original of a migrated file, removing
// temporary files that crashes left, reading a project, this install's membership table, and
// the app's project functions through the bridge (#161).

#include "ProjectFileTests.h"

#include "BridgeHost.h"
#include "Memberships.h"
#include "ProjectFile.h"
#include "ProjectHost.h"

#include <atomic>
#include <iostream>

#if ! JUCE_WINDOWS
# include <sys/stat.h>
#endif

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

        juce::String contentsOf (const juce::File& file)
        {
            juce::MemoryBlock block;
            file.loadFileAsData (block);
            return block.toString();
        }

        int temporariesBeside (const juce::File& target)
        {
            return target.getParentDirectory()
                .findChildFiles (juce::File::findFiles, false, atomicWriteTemporaryPattern (target),
                                 juce::File::FollowSymlinks::no)
                .size();
        }

        // A generation: a header line with its number and size, then that many bytes, all the
        // same value. Any mix of two generations, or a cut-off one, fails `isWholeGeneration`.
        constexpr size_t generationBytes = size_t { 4 } * 1024 * 1024;

        juce::MemoryBlock generation (int number)
        {
            const auto header =
                "generation " + juce::String (number) + " " + juce::String ((juce::int64) generationBytes) + "\n";
            juce::MemoryBlock block (header.toRawUTF8(), header.getNumBytesAsUTF8());
            juce::MemoryBlock body (generationBytes);
            body.fillWith ((juce::uint8) (number % 251));
            block.append (body.getData(), body.getSize());
            return block;
        }

        /** The generation the file holds whole, or -1 if it is anything else. */
        int wholeGenerationIn (const juce::File& file)
        {
            juce::MemoryBlock block;
            if (! file.loadFileAsData (block))
                return -1;

            const auto* bytes = static_cast<const char*> (block.getData());
            const auto* end = bytes + block.getSize();
            const auto* newline = std::find (bytes, end, '\n');
            if (newline == end)
                return -1;

            const auto words =
                juce::StringArray::fromTokens (juce::String (bytes, (size_t) (newline - bytes)), " ", "");
            if (words.size() != 3 || words[0] != "generation"
                || words[2].getLargeIntValue() != (juce::int64) generationBytes)
                return -1;

            const auto number = words[1].getIntValue();
            const auto* body = newline + 1;
            if ((size_t) (end - body) != generationBytes)
                return -1;

            const auto expected = (char) (juce::uint8) (number % 251);
            return std::all_of (body, end, [expected] (char c) { return c == expected; }) ? number : -1;
        }

        /** A save through a link to a project lands in the file it names, and the link stays a link:
            people keep projects in synced folders and link to them. */
        void links (Results& results, const juce::File& folder)
        {
            const auto realFolder = folder.getChildFile ("synced");
            const auto linkFolder = folder.getChildFile ("links");
            realFolder.createDirectory();
            linkFolder.createDirectory();
            const auto real = realFolder.getChildFile ("song.collabgod");
            const auto link = linkFolder.getChildFile ("song.collabgod");
            writeFileAtomically (real, juce::String ("old"));

            // Windows needs developer mode or an administrator to make one; CI's runners can.
            if (! real.createSymbolicLink (link, true) || ! link.isSymbolicLink())
            {
                std::cout << "SKIP links: this user cannot make a symbolic link" << std::endl;
                return;
            }

            results.expect (writeFileAtomically (link, juce::String ("new")).wasOk(), "a save through a link works");
            results.expect (contentsOf (real) == "new", "a save through a link lands in the file it names");
            results.expect (link.isSymbolicLink(), "and the link is still a link");
            results.expect (temporariesBeside (real) == 0 && temporariesBeside (link) == 0,
                            "and leaves no temporary file");

            // A link to a link: followed to the end.
            const auto second = linkFolder.getChildFile ("again.collabgod");
            if (link.createSymbolicLink (second, true))
            {
                results.expect (writeFileAtomically (second, juce::String ("twice")).wasOk()
                                    && contentsOf (real) == "twice",
                                "a save through a chain of links lands in the file at the end");
                results.expect (second.isSymbolicLink() && link.isSymbolicLink(), "and every link stays a link");
            }

            // A link to nothing: refused, rather than making a file where the link was.
            const auto nowhere = linkFolder.getChildFile ("gone.collabgod");
            if (realFolder.getChildFile ("deleted.collabgod").createSymbolicLink (nowhere, true))
            {
                const auto refused = writeFileAtomically (nowhere, juce::String ("x"));
                results.expect (refused.failed(), "a save through a link to nothing fails");
                results.expect (nowhere.isSymbolicLink() && ! realFolder.getChildFile ("deleted.collabgod").exists(),
                                "and changes nothing");
            }
        }

        /** A file the person made read-only is not saved over, and saying so does not take long. */
        void readOnlyFile (Results& results, const juce::File& folder)
        {
            const auto target = folder.getChildFile ("locked.collabgod");
            writeFileAtomically (target, juce::String ("old"));
            target.setReadOnly (true);

            // Root may write to any file on POSIX, so check first. (Windows honours the attribute for everyone.)
            if (target.hasWriteAccess())
            {
                std::cout << "SKIP a read-only file: this user can write to one anyway" << std::endl;
                target.setReadOnly (false);
                return;
            }

            const auto started = juce::Time::getMillisecondCounterHiRes();
            const auto refused = writeFileAtomically (target, juce::String ("new"));
            const auto took = juce::Time::getMillisecondCounterHiRes() - started;
            target.setReadOnly (false);

            results.expect (refused.failed(), "a save over a read-only file fails");
            results.expect (contentsOf (target) == "old", "and leaves it whole");
            results.expect (temporariesBeside (target) == 0, "and leaves no temporary file");
            results.expect (took < 250.0,
                            "and fails at once, not after the retries (" + juce::String (took, 0) + " ms)");
        }

        void basics (Results& results, const juce::File& folder)
        {
            const auto target = folder.getChildFile ("song.collabgod");

            results.expect (writeFileAtomically (target, juce::String ("{\"version\":1}\n")).wasOk(),
                            "a new file is written");
            results.expect (contentsOf (target) == "{\"version\":1}\n", "a new file holds what was written");

            const juce::String text (juce::CharPointer_UTF8 ("{\"name\":\"Gr\xc3\xbc\xc3\x9f"
                                                             "e\"}\n"));
            results.expect (writeFileAtomically (target, text).wasOk(), "an existing file is replaced");
            juce::MemoryBlock raw;
            target.loadFileAsData (raw);
            results.expect (raw.toString() == text && raw.getSize() == text.getNumBytesAsUTF8(),
                            "the replacement is the new text, as UTF-8 with no byte order mark");
            results.expect (temporariesBeside (target) == 0, "no temporary file is left after a write");

            results.expect (writeFileAtomically (target, juce::String()).wasOk() && target.getSize() == 0,
                            "an empty file can be written");

            const auto nowhere = folder.getChildFile ("missing").getChildFile ("song.collabgod");
            const auto failed = writeFileAtomically (nowhere, juce::String ("x"));
            results.expect (failed.failed() && failed.getErrorMessage().isNotEmpty(),
                            "a write into a missing folder fails with a reason");
            results.expect (! nowhere.exists() && ! nowhere.getParentDirectory().exists(),
                            "a failed write makes nothing");

            const auto aFolder = folder.getChildFile ("a folder");
            aFolder.createDirectory();
            results.expect (writeFileAtomically (aFolder, juce::String ("x")).failed() && aFolder.isDirectory(),
                            "a folder is never written over");

            links (results, folder);
            readOnlyFile (results, folder);

#if ! JUCE_WINDOWS
            // A target that cannot be replaced: the write fails, and the old file is untouched.
            const auto locked = folder.getChildFile ("locked");
            locked.createDirectory();
            const auto inside = locked.getChildFile ("song.collabgod");
            writeFileAtomically (inside, juce::String ("old"));
            locked.setReadOnly (true);
            // Root ignores folder permissions (CI's Linux container runs as root), so check first.
            const auto probe = locked.getChildFile ("probe");
            if (probe.create().wasOk())
            {
                probe.deleteFile();
                std::cout << "SKIP a read-only folder: this user can write into one anyway" << std::endl;
            }
            else
            {
                const auto refused = writeFileAtomically (inside, juce::String ("new"));
                results.expect (refused.failed(), "a write into a read-only folder fails");
                results.expect (contentsOf (inside) == "old", "and leaves the old file whole");
                results.expect (temporariesBeside (inside) == 0, "and leaves no temporary file");
            }
            locked.setReadOnly (false);

            // A save keeps the file's permissions.
            const auto shared = folder.getChildFile ("shared.collabgod");
            writeFileAtomically (shared, juce::String ("a"));
            chmod (shared.getFullPathName().toRawUTF8(), 0640);
            writeFileAtomically (shared, juce::String ("b"));
            struct stat info {};
            stat (shared.getFullPathName().toRawUTF8(), &info);
            results.expect ((info.st_mode & 0777) == 0640 && contentsOf (shared) == "b",
                            "a save keeps the file's permissions");
#endif
        }

        /** Saving over a project keeps what it replaced as one backup beside it (#161). */
        void backups (Results& results, const juce::File& folder)
        {
            const auto target = folder.getChildFile ("backed up.collabgod");
            const auto backup = backupFileFor (target);
            results.expect (backup.getFileName() == "backed up.collabgod.backup",
                            "the backup is named after the project: " + backup.getFileName());

            auto saved = saveProjectFile (target, "one\n", 0);
            results.expect (saved.result.wasOk() && contentsOf (target) == "one\n", "a new project is saved");
            results.expect (saved.backup == juce::File() && ! backup.exists(), "a new project has no backup");

            saved = saveProjectFile (target, "two\n", 0);
            results.expect (saved.result.wasOk() && contentsOf (target) == "two\n", "a project is saved over");
            results.expect (saved.backup == backup && contentsOf (backup) == "one\n",
                            "and the version it replaced is the backup");

            saved = saveProjectFile (target, "three\n", 0);
            results.expect (contentsOf (backup) == "two\n", "one generation: the next save replaces the backup");
            results.expect (temporariesBeside (target) == 0 && temporariesBeside (backup) == 0,
                            "and no temporary file is left");

            // A project opened from its backup because the file is damaged: saving over the damaged
            // file leaves the good backup, so a failed save cannot leave two damaged copies.
            target.replaceWithText ("damaged");
            saved = saveProjectFile (target, "restored\n", 0, BackupRule::keep);
            results.expect (saved.result.wasOk() && saved.backup == juce::File() && contentsOf (target) == "restored\n"
                                && contentsOf (backup) == "two\n",
                            "a save that restores from the backup leaves the backup as it was");
            saveProjectFile (target, "after\n", 0);
            results.expect (contentsOf (backup) == "restored\n", "and the next save backs up as usual");

            // Through a link, the backup goes beside the file the link names.
            const auto realFolder = folder.getChildFile ("backup-real");
            const auto linkFolder = folder.getChildFile ("backup-links");
            realFolder.createDirectory();
            linkFolder.createDirectory();
            const auto real = realFolder.getChildFile ("linked.collabgod");
            const auto link = linkFolder.getChildFile ("linked.collabgod");
            writeFileAtomically (real, juce::String ("old"));
            if (real.createSymbolicLink (link, true) && link.isSymbolicLink())
            {
                saved = saveProjectFile (link, "new", 0);
                results.expect (saved.result.wasOk() && contentsOf (real) == "new" && link.isSymbolicLink(),
                                "a project saved through a link lands in the file it names");
                results.expect (contentsOf (backupFileFor (real)) == "old" && ! backupFileFor (link).exists(),
                                "and its backup is beside that file, not beside the link");
            }

            // A read-only project: refused before any backup is touched.
            const auto locked = folder.getChildFile ("locked backup.collabgod");
            saveProjectFile (locked, "a", 0);
            saveProjectFile (locked, "b", 0);
            locked.setReadOnly (true);
            if (! locked.hasWriteAccess())
            {
                saved = saveProjectFile (locked, "c", 1);
                results.expect (saved.result.failed() && contentsOf (locked) == "b"
                                    && contentsOf (backupFileFor (locked)) == "a"
                                    && ! originalFileFor (locked, 1).exists(),
                                "a read-only project is refused, its backup untouched and no original made");
            }
            locked.setReadOnly (false);
        }

        /** A file migrated on open keeps its original beside it before the first save over it. */
        void originals (Results& results, const juce::File& folder)
        {
            const auto target = folder.getChildFile ("Old Song.collabgod");
            const auto original = originalFileFor (target, 1);
            results.expect (original.getFileName() == "Old Song.version-1.collabgod",
                            "the original is named after the project and its version: " + original.getFileName());

            writeFileAtomically (target, juce::String ("version one"));
            auto saved = saveProjectFile (target, "version two", 1);
            results.expect (saved.result.wasOk() && saved.original == original
                                && contentsOf (original) == "version one",
                            "the first save over a migrated file keeps its original");
            results.expect (contentsOf (backupFileFor (target)) == "version one", "as well as the backup");

            saved = saveProjectFile (target, "version two again", 1);
            results.expect (saved.original == juce::File() && contentsOf (original) == "version one",
                            "a later save never replaces the original");

            const auto fresh = folder.getChildFile ("Fresh.collabgod");
            saved = saveProjectFile (fresh, "new", 1);
            results.expect (saved.original == juce::File() && ! originalFileFor (fresh, 1).exists(),
                            "a file not there yet has no original to keep");
        }

        /** Temporary files left by crashed saves go, but only old ones: another copy may be saving. */
        void staleTemporaries (Results& results, const juce::File& folder)
        {
            const auto target = folder.getChildFile ("tidy.collabgod");
            writeFileAtomically (target, juce::String ("x"));

            const auto old = target.getSiblingFile (".tidy.collabgod.00000000000000aa.tmp");
            const auto recent = target.getSiblingFile (".tidy.collabgod.00000000000000bb.tmp");
            const auto oldBackup = target.getSiblingFile (".tidy.collabgod.backup.00000000000000cc.tmp");
            const auto other = target.getSiblingFile (".other.collabgod.00000000000000dd.tmp");
            const auto makeOld = [] (const juce::File& f)
            {
                f.replaceWithText ("partial");
                f.setLastModificationTime (juce::Time::getCurrentTime() - juce::RelativeTime::hours (1));
            };

            makeOld (old);
            makeOld (oldBackup);
            makeOld (other);
            recent.replaceWithText ("being written");

            results.expect (removeStaleTemporaries (target, staleTemporaryAge) == 2,
                            "the old temporary files of a project and of its backup are removed");
            results.expect (! old.exists() && ! oldBackup.exists(), "both are gone");
            results.expect (recent.exists(), "a recent one is left: another copy of the app may be writing it");
            results.expect (other.exists(), "another project's are left");

            makeOld (old);
            juce::String text;
            results.expect (readProjectFile (target, text).wasOk() && ! old.exists() && recent.exists(),
                            "opening a project removes them too");

            makeOld (old);
            results.expect (saveProjectFile (target, "y", 0).result.wasOk() && ! old.exists() && recent.exists(),
                            "and so does saving one");
            recent.deleteFile();
            other.deleteFile();
        }

        void reading (Results& results, const juce::File& folder)
        {
            juce::String text;
            const auto missing = readProjectFile (folder.getChildFile ("nothing here.collabgod"), text);
            results.expect (missing.failed() && missing.getErrorMessage().startsWith ("There is no file"),
                            "reading a missing file says so: " + missing.getErrorMessage());

            const auto aFolder = folder.getChildFile ("not a file.collabgod");
            aFolder.createDirectory();
            const auto isFolder = readProjectFile (aFolder, text);
            results.expect (isFolder.failed() && isFolder.getErrorMessage().contains ("is a folder"),
                            "reading a folder says so: " + isFolder.getErrorMessage());

            const auto target = folder.getChildFile ("read.collabgod");
            const juce::String written (juce::CharPointer_UTF8 ("{\"name\":\"Gr\xc3\xbc\xc3\x9f"
                                                                "e\"}\n"));
            writeFileAtomically (target, written);
            results.expect (readProjectFile (target, text).wasOk() && text == written, "a project is read as UTF-8");

            const auto tooLarge = readProjectFile (target, text, 4);
            results.expect (tooLarge.failed() && tooLarge.getErrorMessage().contains ("larger than any project"),
                            "a file larger than the limit is refused, not read whole: " + tooLarge.getErrorMessage());

            const char notText[] = { '\xff', '\xfe', 'x', '\0', 'y' };
            target.replaceWithData (notText, sizeof (notText));
            results.expect (readProjectFile (target, text).wasOk(),
                            "a file that is not UTF-8 is still read, for loadProject to refuse");
        }

        void memberships (Results& results, const juce::File& folder)
        {
            const auto data = folder.getChildFile ("memberships");
            data.createDirectory();

            const auto a = randomId ("p-", 16);
            const auto b = randomId ("p-", 16);
            results.expect (a.length() == 34 && a.startsWith ("p-")
                                && a.substring (2).containsOnly ("0123456789abcdef"),
                            "a project id is p- and 128 random bits in hex: " + a);
            results.expect (a != b, "two project ids differ");

            juce::String problem;
            Memberships table (data, problem);
            results.expect (problem.isEmpty(), "a missing table is empty, and not a problem");
            results.expect (! table.find (a, { "m-anyone" }).has_value(), "and holds nothing");

            const auto mine = table.add (a);
            results.expect (mine.memberId.startsWith ("m-") && mine.memberId.length() == 34,
                            "a member id is m- and 128 random bits: " + mine.memberId);
            results.expect (mine.secret.length() == 64, "a secret is 256 random bits");
            const auto verifier = Memberships::verifierOf (mine);
            juce::MemoryBlock secret;
            secret.loadFromHexString (mine.secret);
            results.expect (verifier.length() == 64 && verifier == sha256Hex (secret) && verifier != mine.secret,
                            "the verifier is the SHA-256 of the secret's bytes, never the secret");
            results.expect (sha256Hex (juce::MemoryBlock ("abc", 3))
                                == "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
                            "SHA-256 is SHA-256");

            results.expect (table.find (a, { "m-other", mine.memberId }) == mine, "the install finds itself");
            results.expect (! table.find (a, { "m-other" }).has_value(),
                            "but not in a copy of the project whose members do not include it");
            results.expect (! table.find (b, { mine.memberId }).has_value(), "nor in another project");

            const auto again = table.add (b);
            results.expect (again.memberId != mine.memberId && again.secret != mine.secret,
                            "a new member id and secret for every project (#73)");

            const auto second = table.add (a);
            results.expect (table.find (a, { mine.memberId }) == mine && table.find (a, { second.memberId }) == second,
                            "two members of one project, as after copies drifted apart, are both found");

            results.expect (table.share (a, "p-copy").size() == 2 && table.find ("p-copy", { mine.memberId }) == mine,
                            "a project saved as a new one keeps the same member and secret");
            results.expect (table.share (a, "p-copy").empty(), "sharing again adds nothing");
            results.expect (table.share ("p-never", "p-copy2").empty(), "sharing a project it is not in does nothing");

            table.remove (b, again.memberId);
            results.expect (! table.find (b, { again.memberId }).has_value(), "an entry can be taken out again");

            writeFileAtomically (table.file(), table.text());
            Memberships reread (data, problem);
            results.expect (problem.isEmpty() && reread.text() == table.text(),
                            "the table reads back as it was written");
            results.expect (reread.find (a, { second.memberId }) == second, "and finds the same members");
            results.expect (! table.text().contains (verifier), "the table holds secrets, not verifiers");

            const auto good = table.text();
            table.file().replaceWithText ("{ not json");
            Memberships damaged (data, problem);
            results.expect (problem.isNotEmpty() && ! damaged.find (a, { mine.memberId }).has_value(),
                            "an unreadable table is empty, and says why for the log: " + problem);
            const auto kept = data.findChildFiles (juce::File::findFiles, false, "memberships.unreadable-*.json");
            results.expect (kept.size() == 1 && kept[0].loadFileAsString() == "{ not json" && ! table.file().exists()
                                && damaged.refusesWrites().isEmpty(),
                            "and is moved aside before anything can be written over it, secrets and all");
            for (const auto& f : kept)
                f.deleteFile();

            const auto newer = good.replace ("\"version\":1", "\"version\":2");
            table.file().replaceWithText (newer, false, false, "\n");
            Memberships fromNewer (data, problem);
            results.expect (problem.contains ("newer version") && fromNewer.refusesWrites().isNotEmpty()
                                && table.file().loadFileAsString() == newer,
                            "a newer app's table is left where it is, and refuses writes: " + problem);
            table.file().deleteFile();
        }

        /** Answers one call through the bridge, as the web view does, with work done at once. */
        juce::var call (BridgeHost& host, const juce::String& name, const juce::String& json = {})
        {
            juce::Array<juce::var> args;
            if (json.isNotEmpty())
                args.add (juce::JSON::parse (json));
            juce::var answer;
            bridge::dispatch (host, name, args, [&answer] (const juce::var& a) { answer = a; });
            return answer;
        }

        juce::String quoted (const juce::String& text)
        {
            return juce::JSON::toString (text);
        }

        /** The app's project functions, through the bridge, on a real folder (#161). */
        void projectFunctions (Results& results, const juce::File& folder)
        {
            const auto data = folder.getChildFile ("host data");
            const auto projectsFolder = folder.getChildFile ("host projects");
            projectsFolder.createDirectory();
            ProjectHost projects (data, immediately(), fixedFileDialogs (projectsFolder));
            BridgeHost host ({});

            results.expect (! static_cast<bool> (call (host, "newProjectId")["ok"]),
                            "without a project host, project functions are refused");
            host.setProjects (&projects);

            const auto id = call (host, "newProjectId")["result"]["projectId"].toString();
            results.expect (id.startsWith ("p-") && id.length() == 34, "newProjectId gives a random id: " + id);

            const auto member = call (host, "newMember", "{\"projectId\":" + quoted (id) + "}");
            const auto memberId = member["result"]["memberId"].toString();
            results.expect (static_cast<bool> (member["ok"]) && memberId.startsWith ("m-"),
                            "newMember makes a member: " + juce::JSON::toString (member, true));
            results.expect (member["result"]["verifier"].toString().length() == 64
                                && member["result"]["name"].toString().isNotEmpty(),
                            "with a verifier and a name");
            const auto table = data.getChildFile (Memberships::fileName);
            results.expect (table.existsAsFile() && table.loadFileAsString().contains (memberId),
                            "and has written it to the membership table before answering");
            results.expect (! table.loadFileAsString().contains (member["result"]["verifier"].toString()),
                            "which holds the secret, not the verifier");

            const auto query = [&] (const juce::String& projectId, const juce::String& ids)
            {
                return call (host, "findMembership",
                             "{\"projectId\":" + quoted (projectId) + ",\"memberIds\":" + ids
                                 + "}")["result"]["memberId"]
                    .toString();
            };
            results.expect (query (id, "[\"m-someone\"," + quoted (memberId) + "]") == memberId,
                            "findMembership finds this install among a project's members");
            results.expect (query (id, "[\"m-someone\"]").isEmpty(), "and nothing in a project it is not in");

            const auto copy = call (host, "newProjectId")["result"]["projectId"].toString();
            const auto shared =
                call (host, "shareMembership", "{\"from\":" + quoted (id) + ",\"to\":" + quoted (copy) + "}");
            results.expect (static_cast<bool> (shared["ok"]) && query (copy, "[" + quoted (memberId) + "]") == memberId,
                            "shareMembership makes it the same member of a project saved as a new one");

            // A second host reads the table the first wrote: the membership outlives the app.
            ProjectHost later (data, immediately(), fixedFileDialogs (projectsFolder));
            BridgeHost laterHost ({});
            laterHost.setProjects (&later);
            results.expect (call (laterHost, "findMembership",
                                  "{\"projectId\":" + quoted (copy) + ",\"memberIds\":[" + quoted (memberId)
                                      + "]}")["result"]["memberId"]
                                == memberId,
                            "the membership is there after the app starts again");

            const auto chosen =
                call (host, "chooseProjectFile", R"({"purpose":"save","title":"Save As","name":"Song.collabgod"})");
            const auto path = chosen["result"]["path"].toString();
            results.expect (static_cast<bool> (chosen["result"]["chosen"])
                                && juce::File (path) == projectsFolder.getChildFile ("Song.collabgod"),
                            "chooseProjectFile answers with the file picked: " + path);

            const auto save = [&] (const juce::String& text, int version)
            {
                return call (host, "writeProjectFile",
                             "{\"path\":" + quoted (path) + ",\"text\":" + quoted (text) + ",\"keepOriginalOfVersion\":"
                                 + juce::String (version) + ",\"restoresBackup\":false}");
            };
            auto written = save ("first\n", 0);
            results.expect (static_cast<bool> (written["ok"]) && written["result"]["backupPath"].toString().isEmpty(),
                            "writeProjectFile saves a new project, with no backup: "
                                + juce::JSON::toString (written, true));
            written = save ("second\n", 0);
            results.expect (juce::File (written["result"]["backupPath"].toString())
                                == backupFileFor (juce::File (path)),
                            "and saving it again names the backup");

            const auto read = call (host, "readProjectFile", "{\"path\":" + quoted (path) + "}");
            results.expect (read["result"]["text"].toString() == "second\n"
                                && juce::File (read["result"]["backupPath"].toString())
                                       == backupFileFor (juce::File (path)),
                            "readProjectFile gives the text and the backup beside it");

            const auto missing =
                call (host, "readProjectFile",
                      "{\"path\":" + quoted (projectsFolder.getChildFile ("gone.collabgod").getFullPathName()) + "}");
            results.expect (! static_cast<bool> (missing["ok"]) && missing["error"].toString().contains ("no file"),
                            "a file that cannot be read is refused with a reason: " + missing["error"].toString());

            const auto relative = call (host, "readProjectFile", R"({"path":"Song.collabgod"})");
            results.expect (! static_cast<bool> (relative["ok"]) && relative["error"].toString().contains ("full path"),
                            "a path that is not a full path is refused: " + relative["error"].toString());

            const auto opened = call (host, "chooseProjectFile", R"({"purpose":"open","title":"Open","name":""})");
            results.expect (opened["result"]["path"].toString() == path, "the fixed dialog opens what it last saved");

            results.expect (
                ! static_cast<bool> (call (host, "readAppData", R"({"name":"sampleLocations"})")["result"]["exists"]),
                "the sample location table starts missing");
            results.expect (static_cast<bool> (call (host, "writeAppData", R"({"name":"sampleLocations","text":"table
"})")["ok"]),
                            "writeAppData writes it");
            const auto table2 = call (host, "readAppData", R"({"name":"sampleLocations"})")["result"];
            results.expect (static_cast<bool> (table2["exists"]) && table2["text"].toString() == "table\n"
                                && data.getChildFile ("sample-locations.json").loadFileAsString() == "table\n",
                            "readAppData reads it back from sample-locations.json in the data folder");

            const auto stats =
                call (host, "statFiles",
                      R"({"paths":[)" + quoted (path) + R"(,"/no/such/file.wav","relative.wav"]})")["result"]["files"];
            results.expect (
                stats.size() == 3 && static_cast<bool> (stats[0]["exists"])
                    && static_cast<juce::int64> (stats[0]["size"]) == juce::File (path).getSize()
                    && juce::exactlyEqual (static_cast<double> (stats[0]["modifiedMs"]),
                                           (double) juce::File (path).getLastModificationTime().toMilliseconds())
                    && ! static_cast<bool> (stats[1]["exists"]) && ! static_cast<bool> (stats[2]["exists"]),
                "statFiles says what is at each path: " + juce::JSON::toString (stats, true));

            // The window title and whether closing must ask.
            juce::String title;
            int asked = 0;
            host.onProjectState = [&title] (const bridge::ProjectState& s) { title = s.title; };
            host.onCloseRequested = [&asked] { ++asked; };
            call (host, "hello");
            call (host, "setProjectState", R"({"title":"Song - CollabGod","unsaved":true})");
            results.expect (title == "Song - CollabGod" && host.mustAskBeforeClosing(),
                            "setProjectState sets the title, and unsaved changes make closing ask");
            host.requestClose();
            results.expect (asked == 1, "closing with unsaved changes tells the page");
            call (host, "setProjectState", R"({"title":"Song - CollabGod","unsaved":false})");
            results.expect (! host.mustAskBeforeClosing(), "a saved project closes without asking");
            call (host, "setProjectState", R"({"title":"x","unsaved":true})");
            host.pageUnloaded();
            results.expect (! host.mustAskBeforeClosing(), "a page being reloaded has nothing left to ask about");
        }

        /** A table the app cannot write: newMember says so, and leaves no member behind. */
        void unwritableTable (Results& results, const juce::File& folder)
        {
            const auto blocked = folder.getChildFile ("blocked data");
            blocked.replaceWithText ("a file where the data folder should be");
            ProjectHost projects (blocked, immediately(), fixedFileDialogs (folder));
            BridgeHost host ({});
            host.setProjects (&projects);

            const auto refused = call (host, "newMember", R"({"projectId":"p-1"})");
            results.expect (! static_cast<bool> (refused["ok"]) && refused["error"].toString().contains ("membership"),
                            "a membership that cannot be kept is refused: " + refused["error"].toString());
            results.expect (call (host, "findMembership", R"({"projectId":"p-1","memberIds":[]})")["result"]["memberId"]
                                .toString()
                                .isEmpty(),
                            "and is not kept in memory either");
            blocked.deleteFile();

            // A table from a newer app: never written over, so joining is refused with the reason.
            const auto newerData = folder.getChildFile ("newer data");
            newerData.createDirectory();
            const auto newerTable = newerData.getChildFile (Memberships::fileName);
            const juce::String newer (R"({"format":"collabgod.memberships","version":2,"projects":{}})");
            newerTable.replaceWithText (newer);
            ProjectHost newerProjects (newerData, immediately(), fixedFileDialogs (folder));
            BridgeHost newerHost ({});
            newerHost.setProjects (&newerProjects);
            const auto refusedNewer = call (newerHost, "newMember", R"({"projectId":"p-1"})");
            results.expect (
                ! static_cast<bool> (refusedNewer["ok"]) && refusedNewer["error"].toString().contains ("newer version")
                    && newerTable.loadFileAsString() == newer,
                "a newer app's table refuses a new member and is left as it was: " + refusedNewer["error"].toString());
        }

        /** The extension a save adds to a name typed without it. */
        void extensions (Results& results, const juce::File& folder)
        {
            const auto named = [&] (const char* name) { return withProjectExtension (folder.getChildFile (name)); };
            results.expect (named ("Song") == folder.getChildFile ("Song.collabgod"), "a bare name gets .collabgod");
            results.expect (named ("Song v1.2") == folder.getChildFile ("Song v1.2.collabgod"),
                            "a name with a dot keeps all of it: " + named ("Song v1.2").getFileName());
            results.expect (named ("Song.wav") == folder.getChildFile ("Song.wav.collabgod"),
                            "another extension is kept, not replaced");
            results.expect (named ("Song.collabgod") == folder.getChildFile ("Song.collabgod"),
                            "a name that already ends in .collabgod is left as it is");
            results.expect (named ("Song.COLLABGOD") == folder.getChildFile ("Song.COLLABGOD"),
                            "in any case of letters");
            results.expect (withProjectExtension ({}) == juce::File(), "no file stays no file");
        }

        /** Every piece of work given runs before the worker goes, not only the one running (#161). */
        void backgroundAtQuit (Results& results)
        {
            std::atomic<int> ran { 0 };
            {
                BackgroundThread thread;
                auto background = thread.background();
                background ([] { juce::Thread::sleep (200); }, [] {});
                for (int i = 0; i < 3; ++i)
                    background ([&ran] { ++ran; }, [] {});
            }
            results.expect (ran == 3,
                            "work queued behind a slow save still runs at quit: " + juce::String (ran.load()));
        }

        void crashes (Results& results, const juce::File& folder)
        {
            const auto target = folder.getChildFile ("crash.collabgod");
            const auto first = generation (0);
            results.expect (writeFileAtomically (target, first.getData(), first.getSize()).wasOk(),
                            "the crash test's first file is written");

            const auto self = juce::File::getSpecialLocation (juce::File::currentExecutableFile);
            auto& random = juce::Random::getSystemRandom();
            constexpr int rounds = 20;
            int last = 0;
            int interrupted = 0;
            int leftOver = 0;

            for (int round = 0; round < rounds; ++round)
            {
                juce::ChildProcess writer;
                if (! results.expect (
                        writer.start (juce::StringArray { self.getFullPathName(), "--project-file-crash-writer",
                                                          target.getFullPathName() },
                                      juce::ChildProcess::wantStdOut | juce::ChildProcess::wantStdErr),
                        "the crash writer starts"))
                    return;

                // Wait until it is writing: the file holds a whole generation newer than the last.
                const auto deadline = juce::Time::getMillisecondCounter() + 30000;
                while (wholeGenerationIn (target) <= last && writer.isRunning()
                       && juce::Time::getMillisecondCounter() < deadline)
                    juce::Thread::sleep (5);

                juce::Thread::sleep (random.nextInt (40));

                // It only stops by itself if a save failed, which it reports.
                if (! writer.isRunning())
                {
                    results.expect (false,
                                    "the crash writer stopped by itself: " + writer.readAllProcessOutput().trim());
                    return;
                }

                writer.kill();
                writer.waitForProcessToFinish (10000);

                const auto now = wholeGenerationIn (target);
                results.expect (now >= 0,
                                "after kill " + juce::String (round + 1) + " the file holds one whole generation");

                // The backup is whole, or not made yet, and no newer than the project: never damaged. A kill
                // between the backup and the save leaves both holding the same generation.
                const auto backup = backupFileFor (target);
                const auto backedUp = backup.exists() ? wholeGenerationIn (backup) : -2;
                results.expect (backedUp == -2 || (backedUp >= 0 && backedUp <= now),
                                "after kill " + juce::String (round + 1) + " the backup is whole and no newer ("
                                    + juce::String (backedUp) + " and " + juce::String (now) + ")");
                results.expect (now > last, "after kill " + juce::String (round + 1) + " the writer had saved");

                // A kill in the middle of a write leaves that write's temporary file behind.
                const auto temporaries = temporariesBeside (target);
                if (temporaries > leftOver)
                    ++interrupted;
                leftOver = temporaries;
                last = now;
            }

            // If no kill ever landed in the middle of a write, the test proved nothing.
            std::cout << interrupted << " of " << rounds << " kills landed in the middle of a write" << std::endl;
            results.expect (interrupted > 0, "at least one kill landed in the middle of a write");
        }
    }

    int runCrashWriter (const juce::File& target)
    {
        // Start after whatever the file holds, so the test can see this writer has begun.
        juce::MemoryBlock block;
        target.loadFileAsData (block);
        const auto header = block.toString().upToFirstOccurrenceOf ("\n", false, false);
        auto number = juce::StringArray::fromTokens (header, " ", "")[1].getIntValue();

        for (;;)
        {
            // As the app saves a project: its backup first, then the project.
            const auto next = generation (++number);
            const auto result = saveProjectFile (target, next.getData(), next.getSize(), 0).result;
            if (result.failed())
            {
                std::cout << "generation " << number << ": " << result.getErrorMessage() << std::endl;
                return 1;
            }
        }
    }

    int runProjectFileTests()
    {
        const auto folder =
            juce::File::getSpecialLocation (juce::File::tempDirectory)
                .getChildFile ("collabgod-project-file-test-"
                               + juce::String::toHexString (juce::Random::getSystemRandom().nextInt64()));
        folder.createDirectory();

        Results results;
        basics (results, folder);
        backups (results, folder);
        originals (results, folder);
        staleTemporaries (results, folder);
        reading (results, folder);
        memberships (results, folder);
        projectFunctions (results, folder);
        unwritableTable (results, folder);
        extensions (results, folder);
        backgroundAtQuit (results);
        crashes (results, folder);

        folder.deleteRecursively();
        std::cout << results.passed << " passed, " << results.failed << " failed" << std::endl;
        return results.failed == 0 ? 0 : 1;
    }
}
