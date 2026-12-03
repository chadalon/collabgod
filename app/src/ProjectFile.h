// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later

#pragma once

#include <JuceHeader.h>

namespace collabgod
{
    /** Write `size` bytes to `target` so that a crash at any moment leaves either the whole
        old file or the whole new one, never a mix or a truncated file (#25).

        The bytes go to a new temporary file beside the target, which is flushed to the disk
        and then renamed over the target in one step. On POSIX the folder is flushed too, so
        the rename itself survives a power cut; on macOS the flush is F_FULLFSYNC, since a
        plain fsync there does not reach the disk. On Windows a rename refused because another
        program has the file open is tried again for up to a second. If anything fails before the rename, the
        temporary file is removed and the target is untouched. A temporary file can be left
        behind only by a crash; it is named `.<target name>.<random>.tmp` and is never read.

        A target that is a symbolic link is followed, through any chain, and the file it names is
        replaced; the link stays a link. A link to nothing, or a file the person made read-only,
        is refused at once. On POSIX the file keeps its permissions, but not its owner, ACLs or
        extended attributes (macOS Finder tags); on Windows it takes the folder's ACLs.

        Project files and this install's sample location table are written this way. Never
        call it on the audio thread: it blocks on the disk. */
    juce::Result writeFileAtomically (const juce::File& target, const void* data, size_t size);

    /** The same, for text: written as UTF-8, with no byte order mark. */
    juce::Result writeFileAtomically (const juce::File& target, const juce::String& text);

    /** The name pattern of the temporary files `writeFileAtomically` makes beside `target`. */
    juce::String atomicWriteTemporaryPattern (const juce::File& target);

    /** The file a symbolic link names, through any chain of links, or `target` itself if it is not
        a link. Fails for a link to nothing. */
    juce::Result followLinks (const juce::File& target, juce::File& real);

    /** Removes the temporary files that crashed saves of `target` left beside it, but only those last
        changed more than `olderThan` ago: a second copy of the app may be writing a newer one now
        (#161). Returns how many it removed. */
    int removeStaleTemporaries (const juce::File& target, const juce::RelativeTime& olderThan);

    /** How old a temporary file must be before `removeStaleTemporaries` takes it as left by a crash.
        A save takes well under a second, or a few seconds on a slow network share. */
    inline const juce::RelativeTime staleTemporaryAge = juce::RelativeTime::minutes (10);

    /** The one backup kept beside a project: the version its last save replaced. Not part of the
        format, and never sent with the project (docs/project-format.md, "Writing"). */
    juce::File backupFileFor (const juce::File& project);

    /** Where the original of a project migrated from `version` is kept beside it before the first save
        over it: `Song.collabgod` gives `Song.version-1.collabgod`, which that version's app opens. */
    juce::File originalFileFor (const juce::File& project, int version);

    /** What a save does with the backup. */
    enum class BackupRule
    {
        /** The file being replaced becomes the backup. */
        replace,
        /** The backup is left as it is: the project was opened from it because the file is damaged,
            and copying the damaged file over it would leave no good copy if the save then failed. */
        keep,
    };

    struct ProjectSaved
    {
        juce::Result result = juce::Result::ok();
        /** The backup of what this save replaced; none if the project is new. */
        juce::File backup;
        /** The original kept by this save, if it kept one. */
        juce::File original;
    };

    /** Save a project (#161). Before it replaces the file at `target` (following links, as
        `writeFileAtomically` does):

        - if `keepOriginalOfVersion` is above 0 and no original of that version is kept yet, the file
          is copied to `originalFileFor`, so an app of that version can still open it;
        - the file is copied to `backupFileFor`, replacing the backup there, unless `backup` says
          to keep it.

        Each copy and the save itself are atomic, and the project is replaced only once its backup is
        whole, so a crash at any moment leaves a whole project, a whole backup, or both. Old temporary
        files beside both are removed afterwards. Blocks on the disk: never on the message thread. */
    ProjectSaved saveProjectFile (const juce::File& target, const juce::String& text, int keepOriginalOfVersion,
                                  BackupRule backup = BackupRule::replace);

    /** The same, for bytes. The crash test saves through this. */
    ProjectSaved saveProjectFile (const juce::File& target, const void* data, size_t size, int keepOriginalOfVersion,
                                  BackupRule backup = BackupRule::replace);

    /** The largest file readProjectFile reads: far beyond any real project, and well inside what a
        juce::String holds, so opening a huge file by mistake is refused instead of read whole. */
    constexpr juce::int64 largestProjectFile = juce::int64 { 512 } * 1024 * 1024;

    /** Read a whole project file as UTF-8, or say in words why it cannot be read. A file larger than
        `largest` bytes is refused. Removes old temporary files beside it. Blocks on the disk: never on
        the message thread. */
    juce::Result readProjectFile (const juce::File& target, juce::String& text,
                                  juce::int64 largest = largestProjectFile);
}
