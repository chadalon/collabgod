// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later

#pragma once

#include "BridgeContract.h"
#include "Memberships.h"

#include <functional>
#include <memory>

namespace collabgod
{
    /** Runs `work` off the message thread, then `then` on the message thread. Work runs in the order
        it was given, one piece at a time, so two writes to one file land in order. */
    using Background = std::function<void (std::function<void()> work, std::function<void()> then)>;

    /** A worker thread for Background, which finishes what it was given before it is destroyed, so a
        save started just before the app quits still lands. */
    class BackgroundThread
    {
    public:
        /** What becomes of work still waiting when the thread is destroyed. */
        enum class AtQuit
        {
            /** It runs first, for up to 30 seconds: a person who saves and quits expects the save. */
            finishWaitingWork,
            /** It is dropped unrun; the work running is waited for, for up to a second. */
            dropWaitingWork,
        };

        explicit BackgroundThread (const juce::String& threadName = "CollabGod files",
                                   AtQuit atQuit = AtQuit::finishWaitingWork);
        ~BackgroundThread();

        Background background();

        /** Waits until every piece of work given has run, or `milliseconds` have passed; true if it ran. */
        bool waitUntilIdle (int milliseconds);

    private:
        juce::ThreadPool pool;
        std::shared_ptr<bool> alive;
        const AtQuit atQuit;

        JUCE_DECLARE_NON_COPYABLE (BackgroundThread)
    };

    /** Runs both at once, on the caller's thread: for tests, which have no message loop running. */
    Background immediately();

    /** Shows a file dialog and answers on the message thread. */
    using FileDialogs = std::function<void (const bridge::FileDialog&, std::function<void (bridge::ChosenFile)>)>;

    /** The system's own file dialogs, through juce::FileChooser. */
    FileDialogs systemFileDialogs();

    /** `file` with `.collabgod` added after its whole name, unless it already ends in it: a name
        typed in the save dialog without the extension, so the file opens again. */
    juce::File withProjectExtension (const juce::File& file);

    /** No dialog: saving picks `name` in `folder`, and opening picks the file last picked for saving.
        For the bridge self-check and the tests, which have nobody to answer a dialog. */
    FileDialogs fixedFileDialogs (const juce::File& folder);

    /**
        The app's side of saving and opening projects (#161): the file dialogs, reading and writing
        project files off the message thread, and what this install keeps in its data folder (its
        membership table and its sample location table). The page decides what to save and what a
        file means; this only moves bytes and keeps secrets.

        Everything here is called on the message thread, and every reply is given there.
    */
    class ProjectHost
    {
    public:
        ProjectHost (const juce::File& dataFolder, Background, FileDialogs);

        void chooseProjectFile (const bridge::FileDialog&, const bridge::Reply<bridge::ChosenFile>&);
        void readProjectFile (const bridge::FilePath&, const bridge::Reply<bridge::ProjectText>&);
        void writeProjectFile (const bridge::ProjectSave&, const bridge::Reply<bridge::SavedProject>&);
        void readAppData (const bridge::AppDataRead&, const bridge::Reply<bridge::AppDataText>&);
        void writeAppData (const bridge::AppDataWrite&, const bridge::Reply<void>&);
        void statFiles (const bridge::FileStatsRequest&, const bridge::Reply<bridge::FileStats>&);
        static bridge::NewProjectId newProjectId();
        bridge::Membership findMembership (const bridge::MembershipQuery&);
        void newMember (const bridge::NewMemberRequest&, const bridge::Reply<bridge::NewMember>&);
        void shareMembership (const bridge::MembershipShare&, const bridge::Reply<void>&);

        /** The app's data folder, where the tables are kept. */
        const juce::File& dataFolder() const { return folder; }

        /** The file in the data folder that holds a table the page keeps. */
        juce::File appDataFile (bridge::AppDataName) const;

        /** The display name a new member gets until first run (#70): this machine's user name. */
        static juce::String defaultMemberName();

    private:
        /** Writes the membership table as it is now, then calls `then` with how it went. */
        void saveMemberships (std::function<void (juce::Result)> then);

        /** Writes the table again after a rollback, so the disk matches memory; failures are logged. */
        void rewriteMemberships();

        const juce::File folder;
        const Background background;
        const FileDialogs dialogs;
        Memberships memberships;

        JUCE_DECLARE_NON_COPYABLE (ProjectHost)
    };
}
