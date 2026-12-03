# The audio thread

The audio thread fills the sound card's buffer, a few milliseconds of sound at a time, and it has to finish before the card needs the next one. If it waits for anything, even once, the person hears a click or a gap, and it is very hard to find out afterwards why. This document is the rules for code that runs there, how to talk to it from other threads, what the engine itself does there, and the check that catches a broken rule in tests (#28).

The requirements behind it: the audio thread never waits on the network, the disk or the interface (NFR-3), and a remote edit never causes a dropout (NFR-4).

## What runs on the audio thread

- **The device's callback.** JUCE's `AudioDeviceManager` calls the app's callbacks from the driver's thread once per block: `EngineHost`'s timer at the start and end of the block (`app/src/EngineHost.cpp`, `CallbackTimer`), and Tracktion Engine's `DeviceManager` between them. Tracktion's callback runs the playback graph: every clip, plugin, level meter and the mix.
- **Tracktion's worker threads**, when the engine uses more than one audio thread (the setting from #27, one by default until #113). The device's callback hands parts of the graph to them and waits for them to finish. They are audio threads too, and the same rules apply.
- **Plugins**, which the graph calls. A plugin's own code breaks these rules more often than anyone would like. That is the plugin's business, but see "Values that move live" below.

Anything called from these, however deep, is on the audio thread. A function that is sometimes called there is held to these rules everywhere.

## The rules

On the audio thread, never:

- **Allocate or free memory.** No `new`, `delete`, `malloc` or `free`, and nothing that does them for you: growing a `std::vector`, `juce::Array`, `juce::MidiBuffer` or a map beyond what was reserved, making or copying a `juce::String`, `juce::var`, `juce::ValueTree` or `std::function` that captures more than a pointer or two, `std::make_shared`, throwing an exception.
- **Lock.** No `std::mutex`, `juce::CriticalSection`, `juce::ReadWriteLock`, `juce::SpinLock::enter` or `std::shared_mutex`, even one that is "only ever held for a moment": the thread holding it can be put to sleep by the operating system while the audio thread waits for it. Trying a lock and doing without it if it is taken (`juce::ScopedTryLock`, `try_lock`) is allowed.
- **Wait.** No sleeping, yielding, condition variables, `juce::WaitableEvent`, semaphores, joining a thread, or spinning until another thread does something.
- **Touch the disk, the network, the interface or the log.** No file reads or writes, sockets, `log()`, `DBG`, the web view or anything in `packages/bridge`.
- **Post messages.** No `juce::AsyncUpdater::triggerAsyncUpdate`, `juce::MessageManager::callAsync`, `ChangeBroadcaster::sendChangeMessage` or `juce::Timer`: each of these allocates or locks in JUCE's message queue on some platform. The message thread asks instead (below).
- **Read or change the model.** The session model, the project and Tracktion's `Edit`, `ValueTree`s and `CachedValue`s belong to the message thread. The audio thread gets what it needs through a queue or an atomic.
- **Do work that grows with the session** without a limit the block can afford. A loop over every clip in a 5,000-clip session, every block, is a dropout waiting for a big enough session.

What is fine:

- Atomics that are lock-free on every machine we build for: `std::atomic` of `bool`, integers, `float`, `double` and pointers. A `static_assert (std::atomic<T>::is_always_lock_free)` says so. An atomic of a struct larger than 8 bytes is often not, and quietly takes a lock (E7 below).
- `RealtimeQueue` (`app/src/RealtimeQueue.h`), below.
- Buffers allocated before the audio thread starts, sized for the largest block the device will ask for (`audioDeviceAboutToStart` or `prepareToPlay` is where they are made).
- Arithmetic, `juce::FloatVectorOperations`, `juce::SmoothedValue`, `std::array`, and anything else that only touches memory it already has.

## Talking to the audio thread

**A value that only needs its latest state** (a volume, a playing flag, a position): one atomic. The message thread stores, the audio thread loads.

**Messages** (a command, an event, a report): a `RealtimeQueue<Message>`, one for each direction. It has a fixed number of slots, one thread pushes and one pops, and neither ever waits: a full queue refuses the message and an empty one returns nothing. Messages are plain data: numbers, ids, pointers. The constructor allocates, so the queue is made on the message thread before the audio thread uses it, with room for the worst burst.

- **From the audio thread** (a late callback, a meter reading, a "this happened"): the audio thread pushes, and the message thread pops on a timer it already has (`EngineHost::poll` runs every 20 ms). The audio thread never wakes the message thread up; it cannot without posting a message. If the queue is full the audio thread drops the message and counts it, so the message thread can say that some were lost. `EngineHost`'s late-callback reports work this way: the audio thread pushes how long each late block took, and `poll` logs them.
- **To the audio thread** (a command from the interface, the projection's edits that are not Tracktion's): the message thread pushes, and the audio thread pops everything waiting at the start of its block. If the queue is full the message thread keeps the message and tries again next tick.

**An object the audio thread uses** (a table, a curve, a plugin's state, anything that allocates to build): build it on the message thread and push a pointer to it. The audio thread pops it, starts using it, and pushes the one it was using onto a second queue, back to the message thread, which deletes it. The audio thread never deletes anything. Make the queue back as large as the queue in, so there is always room to return the old one. `testHandOver` in `app/src/RealtimeTests.cpp` is the pattern.

## Values that move live

Any value a person or another member moves while the music plays (volume, pan, a send, later plugin parameters) is smoothed on the audio thread: the audio thread moves towards the new value over a few milliseconds instead of jumping to it. A jump is a click; the engine-toolchain spike's tone generator applied its level in steps and clicked (`engine-toolchain` finding 9). This is the audio thread's job, not the sender's, because only the audio thread knows where in the block a change lands, and a remote member's changes arrive in bursts.

- **Volume and pan** go through Tracktion's `VolumeAndPanPlugin`, which smooths both over 15 ms with `juce::SmoothedValue` (`smoothingRampTimeSeconds`), whatever the block size. `testLiveValuesAreSmoothed` measures it on the app's own engine: a change from 0 to -40 dB took 12 ms from 10% to 90%, and no step between two samples was more than 0.2% of the whole change. Keep it there: do not set `smoothingRampTimeSeconds` to 0, which Tracktion's own tests do.
- **Our own processing**, when there is some, uses `juce::SmoothedValue` (or the same idea) with a ramp of at least 10 ms for levels. Set the target from the audio thread, from a value it read from an atomic or a queue.
- **Engine values are set through automatable parameters**, never by assigning Tracktion's cached values, which changes the saved state but not what plays (`engine-toolchain` finding 5, #29).
- **Plugin parameters** (PLG-5) are smoothed by the plugin, if at all: the host passes the value on and a plugin decides how to apply it. Most commercial synths and effects smooth their main controls; some do not. When the app moves a plugin's parameter for another member it sends values as they arrive, never fewer, so a plugin that smooths has what it needs. Whether that is enough for the plugins we use is a check for the plugin work, on the maintainers' machines.
- **Clips that an edit cuts while they sound** are the same problem in another form (`engine-projection` finding 8). The engine projection crossfades them; see "Fades on edits" below.

## Fades on edits

An edit that moves, trims, turns down or removes a clip while it plays would cut its audio mid-waveform, and Tracktion swaps playback graphs with no crossfade. So `EngineProjection` (`app/src/EngineProjection.cpp`, #29, ADR-0022) never changes a sounding clip in place. It all happens on the message thread, through Tracktion's own clip fades; the audio thread does nothing new.

- The message thread does not know which block the new graph starts on, so the change is made from a **look-ahead** past the playhead: twice the longest recent graph rebuild, plus two blocks and 20 ms, between 30 and 500 ms. If the audio thread has not called back for longer than a block, the playhead read is that far out of date and the audio will catch up on what its buffer allows, so that much is added. After each batch the engine checks whether the audio had already passed where a fade begins by the time the new graph was ready. It counts each such **late fade** (`EngineProjection::Stats::lateFades`), which may have been heard as a cut, and from then on adds twice the most recent lateness to the look-ahead. CI's Mac found these: its simulated sound card, held up, rendered up to 100 ms of blocks back to back to catch up, past the look-ahead. The simulated card now catches up three blocks back to back at most, then paces itself, since a driver asks for a block at a time. A stall a test asks for (`stall`, `--simulated-stalls`) loses its time, as a driver's dropout does, instead of rendering it afterwards. Limiting the catch-up to two blocks and dropping the rest lost time on CI's Mac, whose timers oversleep, and `app_audio` counts blocks.
- The clip as it was stays, without the model's id, cut at the look-ahead plus 10 ms, with a 10 ms fade out at its end. Its node in the new graph takes over its old node's state, so it plays on without a break.
- The clip as it now is starts at the look-ahead, its offset moved to match, with a 10 ms fade in. Where the two overlap they play the same audio at the same moment, so the sum crosses over smoothly whatever changed.
- A timer on the message thread, every 20 ms while there are fades, removes the old clip once the playhead is past its fade. It writes the new one whole once its fade is over and it no longer sounds, or at once when the transport stops or the playhead goes back. A clip the playhead is not near is changed at once, with no fade.
- **What is left: a fresh reader for the clip that fades out.** Tracktion's `WaveNodeRealTime` keeps a clip's file reader across a new graph only if the clip's start, end and offset are all the same (`replaceStateIfPossible`, which compares a hash of them). Otherwise the new graph reads the clip with a new reader, crossfaded over 10 samples from the old one's last sample. Where the file's rate is the device's, the new reader gives exactly the same samples and nothing is heard. Where it is not (a 44.1 kHz sample on a 48 kHz device, the usual case), its resampler (`LagrangeResamplerReader`) starts without the samples before its position, so its first few samples are a little off. After the crossfade, that leaves a step of about 0.01 to 0.02 at full scale, one block after the edit. Cutting the old clip at the look-ahead changes its end while it sounds, so it gets a new reader. Writing the new clip whole after its fade did too, until it waited for the clip to stop sounding (#29). At 48 kHz with tones, `--edit-check --simulated-audio --simulated-rate 48000` finds about one such click in 4,000 storm edits, and none at 44.1 kHz. Fixing the rest needs Tracktion to keep the reader when only a clip's end changes, or to prime the resampler from the samples before its position, as its cached `WaveNode` does. That is a report or patch upstream.
- A clip that has not started yet but starts inside the look-ahead may or may not be started by the old graph before the new one plays. If it starts after the look-ahead, the old graph never reaches it and it is removed at once. Otherwise it stays until its own fade in is over and 10 ms more, so the new graph plays it exactly as the old one would have up to there. Cutting it at the look-ahead instead shrank its fade in to nothing when it started just before the look-ahead, and it came in at full level: `--edit-check` found it, and `--projection-test` now edits a clip starting every 5 ms through the look-ahead.
- A clip with less than 20 ms left after the look-ahead still starts at the look-ahead, with what is left fading in and out over half each; with under 2 ms left it is silent until the playhead is past. Playing it as it was let the new graph start it mid-waveform, with only Tracktion's 10-sample ramp: `--edit-check` found that on CI's Mac, where rebuilds are slower and the look-ahead longer, and `--projection-test` now edits and adds clips ending every 4 ms through the look-ahead.

`--projection-test` measures it on every kind of edit: the largest step between two samples after an edit must be under a tenth of how far the output moved, where a cut would be all of it. It was under a hundredth in every case on the cloud machine.

## Resampling

A sample whose rate is not the device's (a 44.1 kHz file on a 48 kHz output, the usual case) is resampled as it plays. Tracktion's default resampler for a clip read with proxies off, `LagrangeResamplerReader` in its `WaveNodeRealTime`, reads a whole number of source frames each block and resamples them at that block's rounded ratio, so each block starts a fraction of a frame from where the last one ended. On the MacBook that was heard as crackle all through `--edit-check`, with no edit near: a tick at the start of nearly every block, about -67 dBFS above 8 kHz, where the tones have nothing.

So `EngineProjection` gives a clip whose file is resampled Tracktion's sinc resampler instead (`ResamplingQuality::sincMedium`, libsamplerate's medium quality), which keeps its read position across blocks: the ticks went to -122 dBFS. A clip whose file is at the device's rate keeps the Lagrange one, which then passes samples through untouched. The sinc one is worse there, since its filter starts from silence whenever an edit has a clip read afresh. When the device's rate changes, every clip gets the resampler for the new rate (`EngineProjection::changeListenerCallback`). `--projection-test` plays a 44.1 kHz tone on a 48 kHz card, added there and added before the card changed rate, and fails on Lagrange's ticks.

What is left: with an edit every display frame, graph rebuilds leave smaller ticks at the start of most blocks, about -81 dBFS above 8 kHz at 48 kHz with the sinc resampler and -96 dBFS at the file's own rate. The sinc resampler's work per block on a real machine, with many clips, is a manual check (#29). Its reads go through the same file cache lock as the Lagrange one's (the engine's known breaks), in chunks of 256 frames, so a little more often per block.

## Checking edits on a real machine

Whether edits while playing cause dropouts (NFR-4) is judged on the maintainers' machines, by the app's own late-callback count (`engine-projection` findings 12 and 13). `CollabGod --edit-check` does the whole check and writes down what it found, so it can be run the same way on every machine and again after every change:

1. Build the app (`npm run build`), start it once, and choose the output to test in its audio settings (the check uses that choice and changes nothing). Close it.
2. Leave open what is usually open (a browser, a chat app), and close nothing on purpose.
3. Run the check from the repository root and wait about 5 minutes, without using the machine:
   - Windows (PowerShell): `.\build\app\collabgod_artefacts\Release\CollabGod.exe --edit-check | Out-Host`
   - macOS: `build/app/collabgod_artefacts/Release/CollabGod.app/Contents/MacOS/CollabGod --edit-check`
4. It ends with `PASSED` or `FOUND A PROBLEM` and the folder it wrote (`CollabGod edit checks/<date and time>` in the home folder). Paste `report.md` into the issue, and attach `results.json` and `bench.md`.
5. If it lists clicks, listen to `output.wav` at those times. If it found late callbacks, run it again with `--realtime-stacks` and compare the stacks in the report with E1 to E9 below.

What it does: it plays a session it makes, about 1,000 clips of pure tones on 8 tracks, each clip with 10 ms fades of its own, through the same bridge commands and `EngineProjection` the app uses. Three phases of 20 seconds each: playing with no edits, about ten edits a second as a drag makes, and three edits every display frame at the clips the playhead is in, with tracks removed and added. Then the same three again with every other CPU kept busy. For each phase it counts late callbacks, the driver's own dropouts (not on CoreAudio), fades, batches and graph rebuild times. It also records what the engine played, through Tracktion's output processor hook, and looks for steps no tone or fade makes: a click from an edit, or a gap where a clip's read missed the file cache. The report also counts late fades per phase: a few with no clicks means the look-ahead grew as it should; many means it is too short on that machine. For each click the report says how big a step it was, whether it fell at a block start (most likely a new graph that did not pick up where the old one left off) or inside a block (the edge of a clip with no fade), and the batch sent just before it. It also measures how sharply blocks bend at their very start, at the median, in dB ("Ticks at block starts"): each such tick is too small to be a click, but when most blocks have one they are heard as crackle, as the Lagrange resampler made them ("Resampling" above). It fails on any click; on ticks at block starts over -70 dB in the still or edits phase (the storm's own rebuild ticks are reported, not judged); a storm with no fades, or a phase with edits that had more late callbacks or driver dropouts than the same pass with none.

What it cannot see: a click the driver or the sound card adds after the engine (a late callback is counted, but not heard in `output.wav`), and how it sounds on headphones. Listen to a minute of `output.wav`, and to the app on headphones once edits can be made there (#32).

`--seconds`, `--clips`, `--no-load`, `--no-bench` and `--out` change the run; `--help` lists them. ctest's `app_edit_check` runs a short one on a simulated sound card whose audio thread is held up for 60 ms every 250 ms (`--simulated-stalls`), so the check keeps working and edits on a busy machine stay covered; there the timing is only informational.

## The engine's own code

Most of what runs on the audio thread is Tracktion Engine's and JUCE's, not ours, and they do not keep every rule. The app cannot change their code without patching it, so the rule for these is: know each one, choose settings that avoid the worst, and measure the rest as late callbacks on real machines. These were found by the check below and by the Phase 0 spikes, on the pinned Tracktion Engine and JUCE (`cmake/Dependencies.cmake`). A Tracktion Engine update can add or remove some; the check says which.

### Found in the spikes

- **Tracktion's default clip node waits on its file cache.** `WaveNode` reads through Tracktion's audio file cache and waits up to 3 ms for it on every read (`isOfflineRender ? 5000 : 3` in `WaveNode::processSection`), spinning and yielding, and every edit sets the cache's own threads working (`engine-projection` finding 4). On the cloud machine this was what caused late blocks during edits. The check sees it as hundreds of waits in `AudioFileCache::CachedFile::LockedReaderFinder` during an edit storm. **The product plays clips with proxies off** (`setUsesProxy (false)`), which makes Tracktion use `WaveNodeRealTime`, whose reads give up at once and leave the clip silent for the block instead (#29).
- **Tracktion's thread pool makes the audio thread wait for its workers.** With more than one audio thread, the device's callback waits for the workers to finish their part of the graph. On a 4-core Mac this caused dropouts during edits and one audio thread did not (`engine-projection` findings 5 and 13). **The product uses one audio thread by default** (#27); #113 is finding out why.
- **A change in the MIDI device list stops the transport** (`engine-toolchain` finding 10). Not a wait, but it stops what is playing; #101 and #125 own it. The edit storm in the test stops once a run on every platform even with no MIDI device and no change in the list, around Tracktion's first MIDI scan, and plays again (#101).

### Found by the check

In the product's configuration (one audio thread, proxies off), playing 40 clips on 6 tracks on a simulated sound card. "Per block" is every block, playing or not; the edit storm adds no new kinds. Each has an id the test uses (`knownEngineBreaks` in `app/src/RealtimeTests.cpp`). An id is never used again: there is no E3 now (below).

| Id | What | Where | When | What holds the other side |
| --- | --- | --- | --- | --- |
| E1 | Read lock on the list of playback contexts | `DeviceManager::audioDeviceIOCallbackInternal` (`contextLock`, a `std::shared_mutex`) | Per block | The message thread, while an edit's playback context is added or removed and while devices close |
| E2 | Read lock on the MIDI inputs, then each input's own lock | `DeviceManager::broadcastStreamTimeToMidiDevices`, `MidiInputDevice::masterTimeUpdate` | Per block | The message thread, during a MIDI device scan that changes the list |
| E4 | Per-edit bookkeeping locks | `Edit::updateModifierTimers`, `EditPlaybackContext::fillNextNodeBlock` and the `MidiNoteDispatcher::dispatchPendingMessagesForDevices` it ends with (`deviceMutex`, a `std::shared_mutex`), `LiveMidiInjectingNode::process` (`liveMidiLock`) | Per block, per edit or per track | The message thread, when modifiers or live MIDI are added or an edit's MIDI outputs change, and the playback context |
| E5 | Read lock on Tracktion's pool of scratch buffers | `AudioScratchBuffer::BufferList::get`, from the resampling reader | Per clip read | Any thread that needs a scratch buffer when the pool has none free, which grows the pool under a write lock |
| E6 | JUCE's `ReadWriteLock` around each file cache read | `ReadWriteLock::tryEnterRead` and `exitRead`, under `AudioFileCache::CachedFile::read` | Per clip read. `exitRead` signals a `WaitableEvent`, which locks a mutex; `tryEnterRead` takes a `SpinLock`, which yields when another thread has it (seen in about half the runs) | The file cache's own thread, while it maps files in and out |
| E7 | A lock inside an atomic | `WaveNodeRealTime::processSection`, storing an atomic too wide for the processor to store in one instruction, which `libatomic` does under a lock | Per clip read, on Linux. On Windows and macOS the compiler's own wide atomics may or may not be lock-free | Any other thread touching the same atomic, for a few nanoseconds |
| E8 | Allocation in level meters | `LevelMeasurer::Client::updateAllChannels`, growing a vector when a meter sees a new channel count | About one per edit that adds a track, during the storm (46 in 230 edits) | Nobody: the allocation itself is the problem |
| E9 | Tracktion's crash tracer | `CrashStackTracer`, which every function marked `CRASH_TRACER` makes on entry and destroys on exit: it adds itself to one list for the whole process, under a `juce::SpinLock`, and the list grows past 100 entries | Per block, in `EditPlaybackContext::nextBlockStarted` and others. The spin lock yields when another thread holds it, which one run in seven saw | Every thread in Tracktion Engine: about 500 functions are marked, most of them on the message thread |

About 35 locks per block in all, at rest, in a 6-track session. Nearly all are uncontended nearly always, which is why the Windows desktop showed no dropouts during edits (`engine-projection` finding 12), but each is a place the audio thread can wait for the message thread when that thread is busy with exactly the thing a remote edit makes it do: rebuilding the playback graph. The test of whether that matters is the late-callback count on the maintainers' machines (#29), not this list.

What the product does about them:

- **Nothing in the app's own code may join this list.** A break whose stack is not one of these fails `app_realtime`.
- **E3 is gone.** It was the audio inputs: Tracktion makes a wave input for every input channel the sound card has, opened or not, and fed each one every block under locks (`WaveInputDevice::consumeNextAudioBlock`, `WaveInputDeviceInstance::acceptInputBuffer`), allocating the first time. v1 records nothing, so `EngineHost` tells Tracktion which channels to use itself and lists no inputs (`describeWaveDevices` in `app/src/EngineHost.cpp`, #27). `app_realtime` fails if these come back, and `app_audio` if the engine lists an input. Recording, when it comes, brings them back and needs its own look.
- **E8** happens once per new track, during an edit; the projection (#29) adds every new track in the same batch (`packages/interface/src/engine/diff.ts`), which keeps it to one per batch.
- **E1, E2, E4, E5, E6 and E9** are Tracktion Engine's design. They are worth reporting upstream with these stacks if late callbacks on the Mac point at them.
- **Outside the audio callback**, JUCE's `AudioDeviceManager` holds its own lock (`audioCallbackLock`) around every callback. The message thread takes it only when callbacks are added or removed, which is during device changes. It is outside the part the check watches.

## The check

The app counts what the audio thread does that it must not (`app/src/RealtimeCheck.h`). `EngineHost` marks the audio thread from the start of each block to its end (`CallbackTimer`), and the app replaces the functions that break the rules with ones that look at that mark first and count the break if it is there (`app/src/RealtimeHooks.cpp`). Why it works this way rather than as a sanitizer is ADR-0020. The counting itself is an atomic increment, so the check is on in every build, the Release builds CI tests included, and costs nothing that matters off the audio thread.

| | Linux (glibc) | Windows, macOS |
| --- | --- | --- |
| Allocation and freeing | `malloc`, `calloc`, `realloc`, `free` and the aligned C forms, so C++ allocation too | `operator new` and `operator delete`, not their aligned forms. `malloc` called directly is not seen |
| Locks | pthread mutexes, read-write locks and spin locks, timed or not; not `trylock` | Not seen |
| Waits | Condition variables, semaphores, `sched_yield`, `nanosleep`, `usleep`, `sleep`, `pthread_join` | Not seen |
| Opening files | `open`, `openat`, `fopen` | Not seen |

So the full check runs on Linux, which is CI's (`app-clang-15`) and not a platform the app ships on. It passes there built with clang 15 and with GCC 13, Ubuntu's default compiler, which CI does not build with (#174). Most of what runs on the audio thread is the same code on every platform; the drivers are not. Telling the engine's known breaks from the app's needs the names of the functions on the stack, which the Linux build exports (`ENABLE_EXPORTS` in `app/CMakeLists.txt`); macOS names them too, and on both the test fails if the names stop coming back, so the gate cannot quietly switch itself off. Where the frames have no names (a Windows Release build without symbols) the test runs and prints its counts, but the engine run is not a gate there. A frame of the app's own program with no name (`CollabGod+0x…`) may be the engine's or the app's: Tracktion Engine is linked into the app, and on Linux only exported functions have names, so app code in an anonymous namespace has none either. The test never skips such a frame, so a break under one fails unless a known break says it is seen that way (E8 with GCC), and then only directly above that break's own function. What it cannot see anywhere: Tracktion's worker threads (they are not marked; with one audio thread there are none), atomics that spin, system calls made directly, and reading or writing a file that is already open.

**In the tests.** `CollabGod --realtime-test` (ctest's `app_realtime`) checks the queue, that the check sees each kind of break and only on the audio thread, that every audio callback is marked, that late callbacks reach the log through a queue, that volume and pan are smoothed, and then plays a session through the engine at rest and through a storm of edits while it plays: moves, resizes, moves between tracks, removals, additions, tracks added and removed, volume and pan, about 50 a second for 4 seconds. Every break it sees must be one of E1 to E9. It also plays two configurations the product does not use (proxies on, and two audio threads) and prints what they break beyond the known ones, so this document can be kept true when Tracktion Engine moves.

**A test of your own.** Mark the code with `realtime::ScopedAudioThread`, or run it in an audio callback, and compare `realtime::counts()` before and after. `realtime::setCaptureStacks (true)` keeps the stacks of the first 64 different breaks; `realtime::reports()` names them.

**On a real machine.** The app's log says when the audio thread breaks a rule for the first time, then sums up what it broke at most every 5 minutes. On Linux the engine breaks some every block (E1, E4, E9), so a more frequent line would bury the rest of the log. `CollabGod --realtime-stacks` adds where: the stack of each new place, named on Linux and macOS, and as module and offset on Windows when there are no symbols. Taking a stack is slow, so this is for finding a cause, not for playing.

**When it fails.** The failure prints the stack. Some of the engine's breaks happen only when two threads meet (E6's wait and E9 are seen in some runs and not others), so a new one can show up in one run in several; it is still real. If it is the app's code, fix it with the patterns above. If it is new in Tracktion Engine or JUCE (after a pin moves, say), find out what it is and what holds the other side, then add it to the table here and to `knownEngineBreaks` in the same pull request. A known one can also come back looking new when the compiler inlines differently, so that the first named frame on the stack is its caller, or a function the other compiler had inlined into the known one: that needs only that frame added to `knownEngineBreaks`. GCC 13 on Linux showed four this way (#174): E4's dispatcher lock and E6's `WaitableEvent::signal` as functions of their own, E5 inlined into `AudioScratchBuffer`'s constructor, and E8 under a frame with no name, which the test looks under for that one break only. Run with `--realtime-stacks` to see every frame.

**Turning it off.** Configure with `-DCOLLABGOD_REALTIME_CHECKS=OFF` for a build with AddressSanitizer or anything else that replaces `malloc` itself; the tests that need the check then say they were skipped.

**A stronger check.** Clang 20 has a real-time sanitizer (`-fsanitize=realtime`), which intercepts more of the C library than this does, on Linux and macOS. It needs a Clang the Mac's Xcode does not have, and a second full build in CI. It is worth trying if this check misses something that matters.

## Reviewing code for the audio thread

- Which thread does each new function run on? Say so in its comment if it is the audio thread.
- Does it allocate, lock, wait, log or post a message, directly or in something it calls?
- Is every buffer and queue it uses made before the audio thread starts, and big enough?
- Does anything a person moves live jump instead of ramp?
- Is the work per block bounded, whatever the size of the session?
- Does `npm test` still pass `app_realtime`, and if a known break was added, does this document say why?
