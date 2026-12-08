# Requirements (v0.12)

Eighty requirements across ten areas. Issues refer to these IDs.

Priority:

- **Must**: v1 fails without it.
- **Should**: in v1 if time allows.
- **Later**: recorded so the design does not block it.

Numeric targets were checked against measurements at the Phase 0 review and made final on 2026-11-22 ([`phase-0-review.md`](phase-0-review.md)). The exception is NFR-2, which has not been measured and stays a proposal until Phase 2.

## v1 scope

v1 is a lobby on Windows and macOS, built and tested for two people at once, that can carry one track from an empty session to an exported mix.

**In v1**: desktop app for Windows and macOS; lobbies tested with two people connected at once; members who stay the same person when they come back; presence; timeline with audio clips, MIDI clips, piano roll and automation; basic mixer; VST3 plugins that both people own, with live parameter and state sync; sample indexing, content matching and automatic transfer; save, load, per-person undo and stereo export; the core visual identity.

**Not in v1**: plugins only one person owns; three or more people at once; accounts; first-party instruments and effects; microphone or line-in recording; in-app voice chat; AU, CLAP and Linux; anything in a browser; anything social.

**Audio recording is out of v1** (decided 2026-11-11, issue #6). A take recorded in another program is dragged in as an audio file and reaches the other person through the normal sample transfer. MIDI keyboard recording stays in as DAW-9. When recording is added later, a recorded take should be treated as one more audio file, so it needs nothing new from the sync layer.

**Live playing** (raised 2026-11-19, #120). When someone plays an armed track, the others hear it as it happens and can play along, a little out of sync at first. v1 aims for live MIDI on instrument tracks (LIV-1 to LIV-3). Live audio input waits with recording (LIV-5), and playing tightly in time (LIV-4) and trying someone's playing through your own sound (LIV-6) are later.

**Hardware and controllers** (raised 2026-11-19, #125 to #131). A pad controller or keyboard should work the moment it is plugged in, the way it does in FL Studio or Ableton, and never interrupt playback. v1 aims for controllers that play the armed track with no setup and MIDI learn for any control (HW-1 to HW-3). Ready-made profiles for known controllers, a pad-driven step sequencer and pad lights that follow the lobby are later (HW-4 to HW-6). Mappings belong to the person, not the project: moving a mapped knob makes an ordinary edit, which syncs as any other edit does.

**Several people on one plugin** (decided 2026-11-20, #13). It should feel like two people at one synth. Each sees which plugin the other has up and what they are touching (LOB-10), and nobody is locked out of anything: if one loads a preset while the other turns a knob, the preset loads and the person turning keeps that knob (PLG-10). Another member's preset load should sound no worse to you than it did to them (NFR-4). In the #13 spike, Serum 2 fell silent for about 4 s on the copy that received a preset, though not on the copy where it was chosen, so this is not met yet.

**Sample browser and who has a sample** (raised 2026-12-05, #188 to #190). A person's library should be one glance away inside the app, not only in the system's file browser. In a lobby the library is also half of the picture: a sample another member already has plays for them at once, and one they lack has to transfer first, so the app should show which it will be. A DAW is not a DAW without a browser for its samples, so v1 has one over the chosen sample folders, with search and preview (SMP-10), and aims to show who has each sample in the project (SMP-11). Whether members tell each other what else their libraries hold, so that this can be seen before a sample is added, is not decided (#190). NFR-8 is the limit that holds whichever way that goes.

**Lobby size and identity** (decided 2026-11-12, issue #94, ADR-0006 and ADR-0007). Nothing in the protocol, the session format or the model assumes two people. The relay limits how many are connected at once, and v1 sets that to two and is tested with two. A person is a member of the project, saved in the project, and stays the same person across connections. There are no accounts in v1: identity belongs to one install of the app. Requirements below that say "both" or "the other person" describe two people, the tested case.

## Lobby and presence

| ID | Requirement | Priority |
| --- | --- | --- |
| LOB-1 | A user can create a lobby and receive an invite code. | Must |
| LOB-2 | Other people can join with the code. Any connected member can admit someone joining for the first time. See ADR-0007. | Must |
| LOB-3 | A joiner receives the full session and ends in the same state as the host. | Must |
| LOB-4 | Each person always sees the other's playhead, pointer, selected tracks and selected clips, colour-coded. | Must |
| LOB-5 | A session opens and works solo, with no lobby and no network. | Must |
| LOB-6 | If the connection drops, both keep working locally and edits merge on reconnect. | Should |
| LOB-7 | Each person is a member with a stable identity, and the member list is saved in the project. A dropped connection removes their presence, not their membership, and they return as the same person. See ADR-0006. | Must |
| LOB-8 | The relay limits how many people are connected to a lobby at once. The limit is a relay setting, and v1 is tested with two. | Must |
| LOB-9 | Anyone in the lobby can see who made a clip, a note or an edit. | Should |
| LOB-10 | Everyone sees which plugin windows each member has open and the controls they are touching, colour-coded. | Must |

## Live playing

| ID | Requirement | Priority |
| --- | --- | --- |
| LIV-1 | When a member arms an instrument track and plays, the others hear it live through their own copy of the instrument. Playing is not an edit and never enters the edit log. A delay of about the network round trip is acceptable. | Should |
| LIV-2 | Everyone sees which tracks each member has armed and the notes they are playing as they play, colour-coded. | Should |
| LIV-3 | Each person can mute another member's live playing for themselves only, without muting the track. What LIV-2 shows stays visible while muted. | Should |
| LIV-4 | Live playing is fast and steady enough for people in different cities to play in time together, and each person can see their current delay. | Later |
| LIV-5 | Live audio input, such as a voice or guitar on an armed audio track, is heard by the others, with the same mute and visuals. | Later |
| LIV-6 | While a member plays, another can try that live playing through different presets and effects heard only by themselves, without changing the shared track, then apply what they chose to the track. | Later |

## Hardware and controllers

| ID | Requirement | Priority |
| --- | --- | --- |
| HW-1 | Plugging in or removing a MIDI device never stops or interrupts playback. | Must |
| HW-2 | Any class-compliant MIDI keyboard or pad controller plays the armed or selected instrument track as soon as it is connected, with no setup. Velocity, pitch bend, mod wheel and sustain work. | Should |
| HW-3 | Any mixer control, transport control or plugin parameter can be mapped to a knob, fader, button or pad by selecting the control and moving the hardware (MIDI learn). Mappings belong to the person and their device, are kept on their own install and never enter the project or the edit log. A mapped control counts as held while it moves and as let go after a short pause, as a mouse drag does (PLG-10). | Should |
| HW-4 | Known controllers are recognised and load a ready-made profile with no setup, including two-way feedback such as pad lights and displays. Profiles are files in a documented format that anyone can add. | Later |
| HW-5 | A pad grid can drive a step sequencer and a drum layout: pads play and select drum slots, and steps are entered and shown on the pads. | Later |
| HW-6 | Controller feedback follows the lobby: pad lights and displays show other members' edits and live playing in their colours. | Later |

## Sync

| ID | Requirement | Priority |
| --- | --- | --- |
| SYN-1 | Every edit is an operation, and both machines apply operations in the same order. | Must |
| SYN-2 | Local edits apply instantly, then reconcile once the shared order is confirmed. | Must |
| SYN-3 | Creating, moving, resizing and deleting clips, notes and automation points syncs live. | Must |
| SYN-4 | Adding, removing, renaming and reordering tracks syncs live, as do mixer changes. | Must |
| SYN-5 | Undo reverses only your own edits. | Must |
| SYN-6 | Drags and knob turns stream as live previews, then commit as one edit. | Should |
| SYN-7 | Each person has their own transport: play, stop, playhead position, loop range, metronome and solo are personal and are not part of the edit log. Mute is part of the shared mix. See ADR-0005 and ADR-0013. | Must |
| SYN-8 | A follow mode locks your playhead, play and stop, and loop range to another member's. That member drives: using your own transport controls leaves follow mode. See ADR-0013. | Should |
| SYN-9 | Every operation records the member who made it, and who made what is saved with the project. | Must |

## Plugins

| ID | Requirement | Priority |
| --- | --- | --- |
| PLG-1 | The app scans user-chosen VST3 folders and records each plugin's ID, vendor, name and version. | Must |
| PLG-2 | On join, both sides exchange inventories and work out which plugins are shared. | Must |
| PLG-3 | In a lobby, only shared plugins can be added. Unshared ones are shown but marked. | Must |
| PLG-4 | Adding a plugin on one machine loads the same plugin on the other. | Must |
| PLG-5 | Parameter changes sync both ways and move the controls in the other person's plugin window. | Must |
| PLG-6 | State that is not a parameter, such as a preset load or a wavetable, syncs by sending the plugin's saved state. | Must |
| PLG-7 | A version mismatch between the two installs is detected and shown before the plugin is used. | Should |
| PLG-8 | A plugin crash does not take down the session. | Later |
| PLG-9 | A track using an unshared plugin can be bounced to audio for the other person, and switched back for edits. | Later |
| PLG-10 | Nobody is locked out of a plugin. If one member loads a preset while another turns a knob, the preset loads and the person turning keeps that knob. A hidden edit in progress, such as an LFO shape, is replaced by the preset. | Must |

## Samples

| ID | Requirement | Priority |
| --- | --- | --- |
| SMP-1 | The user chooses sample folders, and the app indexes them in the background. | Must |
| SMP-2 | Each file gets a content identity that survives renaming and moving. | Must |
| SMP-3 | A clip added by one person plays from the other person's local copy when identities match. | Must |
| SMP-4 | When there is no match, the file transfers automatically, in chunks, and resumes after a drop. | Must |
| SMP-5 | Transfer progress is drawn on the clip itself. | Must |
| SMP-6 | Transferred files are stored with the project, not mixed into the user's library. | Should |
| SMP-7 | Near matches, such as the same audio in another format, are offered as suggestions and never applied silently. | Should |
| SMP-8 | Each person can see what a project has received and sent: which files and plugin states, their sizes, and the total. | Should |
| SMP-9 | A transfer never fills the disk. The app checks free space before receiving, pauses a transfer that would not fit, and tells the receiver why and the sender that it is waiting. | Must |
| SMP-10 | An in-app browser shows the chosen sample folders, searches them by name, plays a file before it is added, and adds it to a track by dragging. | Must |
| SMP-11 | Each person can see, for every sample in the project, which members play it from their own library, which have received it through the project, and which are still to receive it. A member whose answer is not known is shown as unknown, never as lacking it. | Should |

## DAW core

| ID | Requirement | Priority |
| --- | --- | --- |
| DAW-1 | Low-latency audio output on Windows and macOS through the standard driver types. | Must |
| DAW-2 | Audio tracks with clips that can be moved, trimmed, split, faded and gained. | Must |
| DAW-3 | Instrument tracks with MIDI clips and a piano roll. | Must |
| DAW-4 | Automation lanes for mixer controls and plugin parameters. | Must |
| DAW-5 | One tempo and one time signature per project. | Must |
| DAW-6 | Projects save and load in a documented, versioned format. | Must |
| DAW-7 | Offline export of the stereo mix to WAV. | Must |
| DAW-8 | Audio clips can be stretched to the project tempo. | Should |
| DAW-9 | MIDI keyboard input and recording. | Should |

## Look and feel

| ID | Requirement | Priority |
| --- | --- | --- |
| UX-1 | A documented design system of the app's own: colour, type, spacing and motion. | Must |
| UX-2 | The timeline, meters and waveforms are drawn on the GPU and hold 60 frames a second. Drawing works with WebGL2 alone, since WebGPU is missing on macOS before 26. | Must |
| UX-3 | Visual effects respond to audio and to lobby events such as a join or an upload. | Should |
| UX-4 | A first-time user places a sample and hears it within one minute of launch. | Should |

## Efficiency, safety and privacy

| ID | Requirement | Priority |
| --- | --- | --- |
| NFR-1 | An edit appears for the other person within 150 ms at the 95th percentile on a typical home connection, including while a sample is transferring. A transfer aims to add no more than 25 ms to that delay. | Must |
| NFR-2 | An idle lobby uses less than 10 kbps. | Should |
| NFR-3 | The audio thread never waits on the network, the disk or the interface. | Must |
| NFR-4 | A remote edit never causes an audio dropout. That includes another member's preset load: it sounds no worse to you than it did to them. | Must |
| NFR-5 | Indexing a 100,000-file library never blocks the app, and later scans only read changed files. | Should |
| NFR-6 | Plugin files never leave a machine. Sample files go only to members of the lobby. | Must |
| NFR-7 | All lobby traffic is encrypted in transit. | Must |
| NFR-8 | What a member's sample library holds, beyond the samples in the project, is shared only if that member agrees to it, only with members of the lobby, and never as paths, folder names or file names. | Must |

## Engineering practice

| ID | Requirement | Priority |
| --- | --- | --- |
| ENG-1 | The session model and sync logic form a library with no interface or audio dependencies. | Must |
| ENG-2 | That library has unit tests, plus randomized tests proving that concurrent edits always converge. | Must |
| ENG-3 | Every pull request builds and tests on Windows and macOS in CI. | Must |
| ENG-4 | Formatting, linting and static analysis are enforced in CI. | Must |
| ENG-5 | Architecture decisions are recorded as short decision records in the repo. | Must |
| ENG-6 | Work is tracked as GitHub issues, grouped into epics and two-week sprint milestones. | Must |
| ENG-7 | Two-client lobby tests run headless in CI. | Should |
