// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later

#include "ProjectHost.h"
#include "Log.h"
#include "ProjectFile.h"

namespace collabgod
{
    // ------------------------------------------------------------------ background work

    BackgroundThread::BackgroundThread (const juce::String& threadName, AtQuit quit)
        : pool (juce::ThreadPoolOptions {}.withThreadName (threadName).withNumberOfThreads (1)),
          alive (std::make_shared<bool> (true)),
          atQuit (quit)
    {
    }

    BackgroundThread::~BackgroundThread()
    {
        *alive = false;
        // Let every save already given finish: a person who saves and quits expects the save.
        // removeAllJobs waits only for the job that is running and deletes the queued ones unrun,
        // so wait for the queue to empty first.
        if (atQuit == AtQuit::finishWaitingWork && ! waitUntilIdle (30000))
            collabgod::log ("Quit with saves still waiting after 30 seconds; they are lost");
        pool.removeAllJobs (true, 1000);
    }

    bool BackgroundThread::waitUntilIdle (int milliseconds)
    {
        const auto deadline = juce::Time::getMillisecondCounter() + (juce::uint32) milliseconds;
        while (pool.getNumJobs() > 0)
        {
            if (juce::Time::getMillisecondCounter() >= deadline)
                return false;
            juce::Thread::sleep (5);
        }
        return true;
    }

    Background BackgroundThread::background()
    {
        return [this, alive = alive] (std::function<void()> work, std::function<void()> then)
        {
            pool.addJob (
                [work = std::move (work), then = std::move (then), alive]
                {
                    work();
                    juce::MessageManager::callAsync (
                        [then, alive]
                        {
                            if (*alive)
                                then();
                        });
                });
        };
    }

    Background immediately()
    {
        return [] (const std::function<void()>& work, const std::function<void()>& then)
        {
            work();
            then();
        };
    }

    // ------------------------------------------------------------------ dialogs

    FileDialogs systemFileDialogs()
    {
        // One dialog at a time; the chooser must live until it has answered.
        auto current = std::make_shared<std::unique_ptr<juce::FileChooser>>();
        return [current] (const bridge::FileDialog& dialog, const std::function<void (bridge::ChosenFile)>& answer)
        {
            if (*current != nullptr)
            {
                answer ({ false, {} });
                return;
            }

            const auto save = dialog.purpose == bridge::FilePurpose::save;
            auto start = juce::File::getSpecialLocation (juce::File::userDocumentsDirectory);
            if (save && dialog.name.isNotEmpty())
                start = start.getChildFile (juce::File::createLegalFileName (dialog.name));

            *current = std::make_unique<juce::FileChooser> (dialog.title, start, "*.collabgod", true);
            const auto flags =
                save ? juce::FileBrowserComponent::saveMode | juce::FileBrowserComponent::warnAboutOverwriting
                     : juce::FileBrowserComponent::openMode;

            (*current)->launchAsync (
                flags | juce::FileBrowserComponent::canSelectFiles,
                [current, answer, save] (const juce::FileChooser& chooser)
                {
                    const auto picked = chooser.getResult();
                    juce::MessageManager::callAsync ([current] { current->reset(); });

                    const auto file = save ? withProjectExtension (picked) : picked;

                    // The dialog asked about replacing the name typed, not this one: ask about this one.
                    if (file == picked || ! file.exists())
                    {
                        answer ({ file != juce::File(), file.getFullPathName() });
                        return;
                    }
                    const auto options = juce::MessageBoxOptions()
                                             .withIconType (juce::MessageBoxIconType::WarningIcon)
                                             .withTitle ("Replace " + file.getFileName() + "?")
                                             .withMessage (file.getFileName() + " already exists in "
                                                           + file.getParentDirectory().getFileName()
                                                           + ". Replacing it overwrites what it holds.")
                                             .withButton ("Replace", 1)
                                             .withButton ("Cancel", 0);
                    juce::NativeMessageBox::showForOptionsAsync (
                        options, [answer, file] (int result)
                        { answer ({ result == 1, result == 1 ? file.getFullPathName() : juce::String() }); });
                });
        };
    }

    juce::File withProjectExtension (const juce::File& file)
    {
        // Added, never swapped: "Song v1.2" is "Song v1.2.collabgod", not "Song v1.collabgod".
        if (file == juce::File() || file.hasFileExtension ("collabgod"))
            return file;
        return file.getSiblingFile (file.getFileName() + ".collabgod");
    }

    FileDialogs fixedFileDialogs (const juce::File& folder)
    {
        auto last = std::make_shared<juce::File>();
        return [folder, last] (const bridge::FileDialog& dialog, const std::function<void (bridge::ChosenFile)>& answer)
        {
            if (dialog.purpose == bridge::FilePurpose::save)
                *last = folder.getChildFile (juce::File::createLegalFileName (
                    dialog.name.isEmpty() ? juce::String ("Untitled.collabgod") : dialog.name));
            answer ({ *last != juce::File(), last->getFullPathName() });
        };
    }

    // ------------------------------------------------------------------ the host

    ProjectHost::ProjectHost (const juce::File& dataFolder, Background b, FileDialogs d)
        : folder (dataFolder),
          background (std::move (b)),
          dialogs (std::move (d)),
          memberships (
              [&]
              {
                  juce::String problem;
                  Memberships table (dataFolder, problem);
                  if (problem.isNotEmpty())
                      collabgod::log (problem);
                  return table;
              }())
    {
    }

    juce::String ProjectHost::defaultMemberName()
    {
        // The full name where the system has one (macOS, often Windows), else the login name.
        auto name = juce::SystemStats::getFullUserName().trim();
        if (name.isEmpty())
            name = juce::SystemStats::getLogonName().trim();
        if (name.isEmpty())
            name = "Me";
        return name.substring (0, 64);
    }

    juce::File ProjectHost::appDataFile (bridge::AppDataName name) const
    {
        switch (name)
        {
            case bridge::AppDataName::sampleLocations: return folder.getChildFile ("sample-locations.json");
        }
        return {};
    }

    void ProjectHost::chooseProjectFile (const bridge::FileDialog& params,
                                         const bridge::Reply<bridge::ChosenFile>& reply)
    {
        dialogs (params, [reply] (const bridge::ChosenFile& chosen) { reply (chosen); });
    }

    void ProjectHost::readProjectFile (const bridge::FilePath& params, const bridge::Reply<bridge::ProjectText>& reply)
    {
        struct Read
        {
            juce::Result result = juce::Result::ok();
            bridge::ProjectText text;
        };
        if (! juce::File::isAbsolutePath (params.path))
        {
            reply.fail ("\"" + params.path + "\" is not a full path to a file");
            return;
        }
        auto read = std::make_shared<Read>();
        const auto file = juce::File (params.path);

        background (
            [file, read]
            {
                read->result = collabgod::readProjectFile (file, read->text.text);
                juce::File real;
                if (followLinks (file, real).wasOk() && backupFileFor (real).existsAsFile())
                    read->text.backupPath = backupFileFor (real).getFullPathName();
            },
            [read, reply]
            {
                if (read->result.failed())
                    reply.fail (read->result.getErrorMessage());
                else
                    reply (read->text);
            });
    }

    void ProjectHost::writeProjectFile (const bridge::ProjectSave& params,
                                        const bridge::Reply<bridge::SavedProject>& reply)
    {
        if (! juce::File::isAbsolutePath (params.path))
        {
            reply.fail ("\"" + params.path + "\" is not a full path to a file");
            return;
        }
        auto saved = std::make_shared<ProjectSaved>();
        const auto file = juce::File (params.path);
        const auto version = static_cast<int> (juce::jlimit<juce::int64> (0, 1000000, params.keepOriginalOfVersion));
        const auto backup = params.restoresBackup ? BackupRule::keep : BackupRule::replace;

        background (
            [file, text = params.text, version, backup, saved]
            { *saved = saveProjectFile (file, text, version, backup); },
            [saved, reply, file]
            {
                if (saved->result.failed())
                {
                    collabgod::log ("Saving " + file.getFullPathName() + " failed: " + saved->result.getErrorMessage());
                    reply.fail (saved->result.getErrorMessage());
                    return;
                }
                reply ({ saved->backup == juce::File() ? juce::String() : saved->backup.getFullPathName(),
                         saved->original == juce::File() ? juce::String() : saved->original.getFullPathName() });
            });
    }

    void ProjectHost::readAppData (const bridge::AppDataRead& params, const bridge::Reply<bridge::AppDataText>& reply)
    {
        auto out = std::make_shared<bridge::AppDataText>();
        const auto file = appDataFile (params.name);
        background (
            [file, out]
            {
                // Missing or unreadable is the same to the page: its tables are caches that start empty.
                out->exists = file.existsAsFile();
                if (out->exists)
                    out->text = file.loadFileAsString();
            },
            [out, reply] { reply (*out); });
    }

    void ProjectHost::writeAppData (const bridge::AppDataWrite& params, const bridge::Reply<void>& reply)
    {
        auto result = std::make_shared<juce::Result> (juce::Result::ok());
        const auto file = appDataFile (params.name);
        background (
            [file, text = params.text, result]
            {
                if (! file.getParentDirectory().createDirectory())
                    *result = juce::Result::fail ("cannot make " + file.getParentDirectory().getFullPathName());
                else
                    *result = writeFileAtomically (file, text);
            },
            [result, reply]
            {
                if (result->failed())
                    reply.fail (result->getErrorMessage());
                else
                    reply();
            });
    }

    void ProjectHost::statFiles (const bridge::FileStatsRequest& params, const bridge::Reply<bridge::FileStats>& reply)
    {
        auto out = std::make_shared<bridge::FileStats>();
        background (
            [paths = params.paths, out]
            {
                for (const auto& path : paths)
                {
                    bridge::FileStatus status;
                    // A relative path means nothing here, and juce::File would assert on it.
                    if (juce::File::isAbsolutePath (path))
                    {
                        const juce::File file (path);
                        status.exists = file.existsAsFile();
                        if (status.exists)
                        {
                            status.size = file.getSize();
                            status.modifiedMs = (double) file.getLastModificationTime().toMilliseconds();
                        }
                    }
                    out->files.push_back (status);
                }
            },
            [out, reply] { reply (*out); });
    }

    bridge::NewProjectId ProjectHost::newProjectId()
    {
        // 128 random bits, as ADR-0017 decision 8 asks: "p-" and 32 hex digits.
        return { randomId ("p-", 16) };
    }

    bridge::Membership ProjectHost::findMembership (const bridge::MembershipQuery& params)
    {
        juce::StringArray ids;
        for (const auto& id : params.memberIds)
            ids.add (id);
        const auto found = memberships.find (params.projectId, ids);
        return { found.has_value() ? found->memberId : juce::String() };
    }

    void ProjectHost::newMember (const bridge::NewMemberRequest& params, const bridge::Reply<bridge::NewMember>& reply)
    {
        const auto entry = memberships.add (params.projectId);
        const bridge::NewMember member { entry.memberId, Memberships::verifierOf (entry), defaultMemberName() };

        // The page adds the member only once the secret is safe on disk.
        saveMemberships (
            [this, reply, member, projectId = params.projectId] (const juce::Result& result)
            {
                if (result.wasOk())
                {
                    reply (member);
                    return;
                }
                memberships.remove (projectId, member.memberId);
                rewriteMemberships();
                reply.fail ("cannot keep this install's membership: " + result.getErrorMessage());
            });
    }

    void ProjectHost::shareMembership (const bridge::MembershipShare& params, const bridge::Reply<void>& reply)
    {
        const auto added = memberships.share (params.from, params.to);
        if (added.empty())
        {
            reply();
            return;
        }

        saveMemberships (
            [this, reply, added, to = params.to] (const juce::Result& result)
            {
                if (result.wasOk())
                {
                    reply();
                    return;
                }
                for (const auto& entry : added)
                    memberships.remove (to, entry.memberId);
                rewriteMemberships();
                reply.fail ("cannot keep this install's membership: " + result.getErrorMessage());
            });
    }

    void ProjectHost::rewriteMemberships()
    {
        // A write queued between the change and its rollback holds the change; this one, queued
        // after both, puts the table on disk back as it is in memory, if the disk lets it.
        saveMemberships (
            [] (const juce::Result& result)
            {
                if (result.failed())
                    collabgod::log ("The membership table could not be written back: " + result.getErrorMessage());
            });
    }

    void ProjectHost::saveMemberships (std::function<void (juce::Result)> then)
    {
        if (const auto refused = memberships.refusesWrites(); refused.isNotEmpty())
        {
            then (juce::Result::fail (refused));
            return;
        }
        auto result = std::make_shared<juce::Result> (juce::Result::ok());
        background (
            [file = memberships.file(), text = memberships.text(), result]
            {
                if (! file.getParentDirectory().createDirectory())
                    *result = juce::Result::fail ("cannot make " + file.getParentDirectory().getFullPathName());
                else
                    *result = writeFileAtomically (file, text);
            },
            [then = std::move (then), result] { then (*result); });
    }
}
