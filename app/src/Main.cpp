// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later
//
// The app's entry point: one window holding the interface in a web view, and the bridge
// between them (#26). See usage() for the command line.

#include <JuceHeader.h>

#include "AudioTests.h"
#include "BridgeHost.h"
#include "BridgeTests.h"
#include "EditCheck.h"
#include "EngineHost.h"
#include "EngineProjection.h"
#include "EngineProjectionTests.h"
#include "EngineTransport.h"
#include "EngineTransportTests.h"
#include "Log.h"
#include "ProjectFileTests.h"
#include "ProjectHost.h"
#include "RealtimeCheck.h"
#include "RealtimeTests.h"
#include "Samples.h"
#include "SimulatedAudio.h"
#include "SmokeTest.h"
#include "WebUi.h"
#include "WebViewBackground.h"

#include <iostream>
#include <vector>

namespace collabgod
{
    namespace
    {
        /** Two seconds of a quiet 220 Hz tone, for the bridge check to import as a person would a sample. */
        bool writeCheckTone (const juce::File& file)
        {
            if (! file.getParentDirectory().createDirectory())
                return false;
            constexpr double rate = 44100;
            std::vector<float> tone (88200);
            for (size_t i = 0; i < tone.size(); ++i)
                tone[i] = 0.25f * (float) std::sin (juce::MathConstants<double>::twoPi * 220.0 * (double) i / rate);
            const float* channels[] { tone.data() };
            file.deleteFile();
            std::unique_ptr<juce::OutputStream> stream = std::make_unique<juce::FileOutputStream> (file);
            juce::WavAudioFormat wav;
            const auto writer = wav.createWriterFor (
                stream,
                juce::AudioFormatWriterOptions().withSampleRate (rate).withNumChannels (1).withBitsPerSample (16));
            return writer != nullptr && writer->writeFromFloatArrays (channels, 1, (int) tone.size());
        }

        juce::String usage()
        {
            return "Usage: CollabGod [options]\n"
                   "  --dev                        Serve the interface from packages/interface/dist in the source "
                   "tree\n"
                   "                               and reload it when it changes (the default in Debug builds)\n"
                   "  --ui-dir <folder>            Serve the interface from this folder, and reload it when it "
                   "changes\n"
                   "  --frame-delivery push|pull   How engine frames reach the page (default pull; ADR-0016)\n"
                   "  --diagnostics                Open the diagnostics panel at start (Ctrl+Shift+D or Cmd+Shift+D "
                   "toggles it)\n"
                   "  --audio-threads <n>          Use n CPUs for audio, the audio thread included, without "
                   "remembering it\n"
                   "                               (default: what was chosen in the audio settings, or 1 until #113)\n"
                   "  --simulated-audio            Play to simulated sound cards instead of this machine's, with "
                   "settings in a\n"
                   "                               temporary folder, so nothing chosen is remembered (--bridge-check "
                   "does this)\n"
                   "  --list-audio-devices         Print every driver type and its output devices, open none, and "
                   "quit\n"
                   "  --bridge-check               Open the window, run the bridge self-check in the page, close the\n"
                   "                               window and exit: 0 if every message crossed the bridge both ways\n"
                   "  --bridge-test                Run the bridge contract tests without a window\n"
                   "  --audio-test                 Run the audio output tests on simulated sound cards, without a "
                   "window\n"
                   "  --project-file-test          Run the project file tests (atomic saves, crashes, backups, "
                   "memberships)\n"
                   "                               without a window\n"
                   "  --sample-test                Run the sample tests (hashes, formats, peaks) without a window\n"
                   "  --projection-test            Run the engine projection tests (#29) on simulated sound cards, "
                   "without a window\n"
                   "  --transport-test             Run the transport tests (#30) on simulated sound cards, without a "
                   "window\n"
                   "  --engine-bench               Measure the engine projection: graph rebuilds at 100, 1,000 and "
                   "5,000 clips,\n"
                   "                               and compressed and stretched clips playing, on a simulated sound "
                   "card\n"
                   "  --engine-bench --cold-files <folder>\n"
                   "                               Instead: play clips from the audio files in a folder this machine "
                   "has not\n"
                   "                               read since its disk was connected, and count missed reads and "
                   "late blocks\n"
                   "                               (docs/realtime.md, \"Files not read before\")\n"
                   "  --realtime-test              Run the audio thread's rule tests (docs/realtime.md) on simulated "
                   "sound cards,\n"
                   "                               without a window\n"
                   "  --realtime-stacks            Log where on the audio thread a real-time rule was broken, not "
                   "only how often\n"
                   "                               (slow: for finding the cause; docs/realtime.md)\n"
                   "  --smoke-test                 Check the linked engine without a window or audio device\n"
                   "  --version                    Print the version and quit\n"
                   + editCheckUsage();
        }

        juce::String valueAfter (const juce::StringArray& args, const juce::String& flag)
        {
            const auto i = args.indexOf (flag);
            return i >= 0 && i + 1 < args.size() && ! args[i + 1].startsWith ("--") ? args[i + 1] : juce::String();
        }

        /** The interface copied beside the app by the build: Contents/Resources/ui in the macOS
            bundle, a `ui` folder next to the executable elsewhere. */
        juce::File bundledUiFolder()
        {
#if JUCE_MAC
            return juce::File::getSpecialLocation (juce::File::currentApplicationFile)
                .getChildFile ("Contents/Resources/ui");
#else
            return juce::File::getSpecialLocation (juce::File::currentExecutableFile).getSiblingFile ("ui");
#endif
        }

        /** Where this install keeps what is its own: settings, the log on Windows, its membership and
            sample location tables. %APPDATA%\\CollabGod, ~/Library/CollabGod or ~/.config/CollabGod. */
        juce::File appDataFolder()
        {
            return juce::File::getSpecialLocation (juce::File::userApplicationDataDirectory).getChildFile ("CollabGod");
        }

        /** The interface's build output in the source tree, which `npm run dev` rebuilds on change. */
        juce::File sourceUiFolder()
        {
            return juce::File (COLLABGOD_SOURCE_UI_DIR);
        }

        /** --list-audio-devices: what the audio settings would offer, without opening a device. */
        int listAudioDevices()
        {
            juce::AudioDeviceManager manager;
            for (auto* type : manager.getAvailableDeviceTypes())
            {
                type->scanForDevices();
                const auto names = type->getDeviceNames (false);
                const auto defaultIndex = type->getDefaultDeviceIndex (false);
                std::cout << type->getTypeName() << ": " << names.size() << " output device"
                          << (names.size() == 1 ? "" : "s") << "\n";
                for (int i = 0; i < names.size(); ++i)
                    std::cout << "  " << names[i] << (i == defaultIndex ? "  (default)" : "") << "\n";
            }
            std::cout << std::flush;
            return 0;
        }

#if COLLABGOD_DEVELOPMENT
        constexpr bool developmentByDefault = true;
#else
        constexpr bool developmentByDefault = false;
#endif
    }

    class MainWindow final : public juce::DocumentWindow
    {
    public:
        MainWindow (BridgeHost& host, UiSettings ui)
            : DocumentWindow (JUCE_APPLICATION_NAME_STRING, juce::Colour (bridge::backgroundArgb),
                              DocumentWindow::allButtons)
        {
            setUsingNativeTitleBar (true);
            page = new WebUi (host, std::move (ui));
            setContentOwned (page, false);
            setResizable (true, true);
            setResizeLimits (640, 400, 10000, 10000);
            centreWithSize (1280, 800);
            setVisible (true);

            // After the last change that recreates the native window (the title bar setting).
            matchWindowBackground (*this, juce::Colour (bridge::backgroundArgb));
        }

        void closeButtonPressed() override { juce::JUCEApplication::getInstance()->systemRequestedQuit(); }

        // JUCE gives the keyboard to the window itself when it opens and each time it is
        // activated, so the page's shortcuts did nothing until it was clicked (#166). Both, since
        // neither is sure to come alone: on Windows JUCE answers activation itself, without the
        // default handling that moves the keyboard, and the keyboard can come back to the window
        // while it stays active, from a dialog of this app's own. Extra calls cost nothing.
        void activeWindowStatusChanged() override
        {
            DocumentWindow::activeWindowStatusChanged();
            if (page != nullptr && isActiveWindow())
                page->focusPage();
        }

        void focusGained (FocusChangeType) override
        {
            if (page != nullptr)
                page->focusPage();
        }

    private:
        /** The content, which the window owns. Null until the constructor sets it. */
        WebUi* page = nullptr;

        JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (MainWindow)
    };

    class Application final : public juce::JUCEApplication
    {
    public:
        const juce::String getApplicationName() override { return JUCE_APPLICATION_NAME_STRING; }
        const juce::String getApplicationVersion() override { return JUCE_APPLICATION_VERSION_STRING; }
        bool moreThanOneInstanceAllowed() override { return true; }

        void initialise (const juce::String& commandLine) override
        {
            juce::StringArray args;
            for (const auto& arg : juce::StringArray::fromTokens (commandLine, true))
                args.add (arg.unquoted());

            if (args.contains ("--help") || args.contains ("-h"))
            {
                std::cout << usage();
                quitWith (0);
                return;
            }

            if (args.contains ("--version"))
            {
                std::cout << versionLine() << std::endl;
                quitWith (0);
                return;
            }

            if (args.contains ("--smoke-test"))
            {
                quitWith (runSmokeTest());
                return;
            }

            if (args.contains ("--bridge-test"))
            {
                quitWith (runBridgeTests());
                return;
            }

            if (args.contains ("--list-audio-devices"))
            {
                quitWith (listAudioDevices());
                return;
            }

            if (args.contains ("--audio-test"))
            {
                quitWith (runAudioTests());
                return;
            }

            if (args.contains ("--realtime-test"))
            {
                quitWith (runRealtimeTests());
                return;
            }

            if (args.contains ("--project-file-test"))
            {
                quitWith (runProjectFileTests());
                return;
            }

            if (args.contains ("--sample-test"))
            {
                quitWith (runSampleTests());
                return;
            }

            if (args.contains ("--projection-test"))
            {
                quitWith (runProjectionTests());
                return;
            }

            if (args.contains ("--transport-test"))
            {
                quitWith (runTransportTests());
                return;
            }

            if (args.contains ("--engine-bench"))
            {
                if (! args.contains ("--cold-files"))
                    quitWith (runEngineBench());
                else if (const auto folder = valueAfter (args, "--cold-files"); folder.isNotEmpty())
                    quitWith (
                        runColdFilesBench (juce::File::getCurrentWorkingDirectory().getChildFile (folder), std::cout));
                else
                {
                    std::cerr << "--cold-files needs a folder of audio files" << std::endl;
                    quitWith (2);
                }
                return;
            }

            if (args.contains ("--edit-check"))
            {
                quitWith (runEditCheck (args, versionLine()));
                return;
            }

            // Not in --help: the crash test starts the app this way, then kills it.
            if (const auto target = valueAfter (args, "--project-file-crash-writer"); target.isNotEmpty())
            {
                quitWith (runCrashWriter (juce::File (target)));
                return;
            }

            startLog();
            log (versionLine() + " on " + juce::SystemStats::getOperatingSystemName());
            log ("Log file: " + logFile().getFullPathName());

            if (args.contains ("--realtime-stacks"))
            {
                realtime::setCaptureStacks (true);
                log ("--realtime-stacks: the log says where the audio thread breaks a real-time rule. The check "
                     "sees "
                     + juce::String (realtime::coverage().describe()));
            }

            HostSettings hostSettings;
            UiSettings uiSettings;

            const auto uiDir = valueAfter (args, "--ui-dir");
            if (uiDir.isNotEmpty())
            {
                uiSettings.folder = juce::File::getCurrentWorkingDirectory().getChildFile (uiDir);
                uiSettings.reloadOnChange = true;
            }
            else if (args.contains ("--dev") || developmentByDefault)
            {
                uiSettings.folder = sourceUiFolder();
                uiSettings.reloadOnChange = true;
            }
            else
            {
                uiSettings.folder = bundledUiFolder();
            }

            hostSettings.development = uiSettings.reloadOnChange;
            hostSettings.showDiagnostics = args.contains ("--diagnostics");
            hostSettings.selfCheck = args.contains ("--bridge-check");

            const auto delivery = valueAfter (args, "--frame-delivery");
            if (delivery == "push")
                hostSettings.frameDelivery = bridge::FrameDelivery::push;
            else if (delivery.isNotEmpty() && delivery != "pull")
            {
                std::cout << "--frame-delivery takes push or pull, not " << delivery << "\n" << usage();
                quitWith (2);
                return;
            }

            log ("Serving the interface from " + uiSettings.folder.getFullPathName());

            EngineHost::Options audio;
            audio.audioThreadsOverride = valueAfter (args, "--audio-threads").getIntValue();
            if (args.contains ("--audio-threads") && audio.audioThreadsOverride < 1)
            {
                std::cout << "--audio-threads takes a whole number of 1 or more\n" << usage();
                quitWith (2);
                return;
            }

            // The bridge check must not depend on a sound card (CI has none) or change what a
            // person chose on their own machine.
            if (args.contains ("--simulated-audio") || hostSettings.selfCheck)
            {
                simulatedSettings = std::make_unique<juce::TemporaryFile> ("collabgod-simulated-audio");
                audio.settingsFolder = simulatedSettings->getFile();
                audio.systemDevices = false;
                audio.extraTypes.push_back (
                    std::make_unique<SimulatedAudioDeviceType> (SimulatedAudioDeviceType::Clock::realTime));
                log ("Simulated audio: no sound card is used, and nothing chosen is remembered");
            }

            engine = std::make_unique<EngineHost> (std::move (audio));
            log ("Settings: " + engine->getSettings().getFile().getFullPathName());

            projection = std::make_unique<EngineProjection> (*engine);
            transport = std::make_unique<EngineTransport> (*engine);

            host = std::make_unique<BridgeHost> (hostSettings);
            host->setEngine (engine.get());
            host->setProjection (projection.get());
            host->setTransport (transport.get());

            // Projects. The bridge check saves and opens real files, in a folder of its own, with no
            // dialog to answer and no table of this person's memberships to change.
            auto dataFolder = appDataFolder();
            FileDialogs dialogs = systemFileDialogs();
            if (hostSettings.selfCheck)
            {
                checkFolder = std::make_unique<juce::TemporaryFile> ("collabgod-bridge-check");
                dataFolder = checkFolder->getFile().getChildFile ("data");
                dialogs = fixedFileDialogs (checkFolder->getFile().getChildFile ("projects"));
                checkFolder->getFile().getChildFile ("projects").createDirectory();
                log ("Bridge check: projects and the data folder are in " + checkFolder->getFile().getFullPathName());
            }
            files = std::make_unique<BackgroundThread>();
            projects = std::make_unique<ProjectHost> (dataFolder, files->background(), std::move (dialogs));
            host->setProjects (projects.get());
            log ("Data folder: " + dataFolder.getFullPathName());

            // Samples (#32), read on a thread of their own so hashing a long file never holds up a save.
            // The bridge check imports a tone the app writes, with no dialog to answer.
            sampleFiles =
                std::make_unique<BackgroundThread> ("CollabGod samples", BackgroundThread::AtQuit::dropWaitingWork);
            if (hostSettings.selfCheck)
            {
                const auto tone = checkFolder->getFile().getChildFile ("samples").getChildFile ("check tone.wav");
                if (! writeCheckTone (tone))
                    log ("Bridge check: could not write " + tone.getFullPathName());
                samples = std::make_unique<SampleHost> (sampleFiles->background(),
                                                        fixedAudioFileDialogs ({ tone.getFullPathName() }));
            }
            else
            {
                samples = std::make_unique<SampleHost> (sampleFiles->background(), systemAudioFileDialogs());
            }
            host->setSamples (samples.get());

            host->onProjectState = [this] (const bridge::ProjectState& state)
            {
                if (mainWindow != nullptr)
                    mainWindow->setName (state.title.isEmpty() ? juce::String (JUCE_APPLICATION_NAME_STRING)
                                                               : state.title);
            };
            host->onQuit = [this] (bool ask)
            {
                if (ask)
                    systemRequestedQuit();
                else
                    quit();
            };

            if (hostSettings.selfCheck)
                startBridgeCheck();

            mainWindow = std::make_unique<MainWindow> (*host, std::move (uiSettings));

            // Started from a terminal (ctest), the app is not activated and its window can open behind
            // others. WKWebView stops requestAnimationFrame in a covered window, and pulled frames come
            // from that loop, so the check would fail on a desktop with other windows open.
            if (hostSettings.selfCheck)
            {
                juce::Process::makeForegroundProcess();
                mainWindow->toFront (true);
            }
        }

        /** The close button, Cmd+Q, or the system: with unsaved changes the page asks the person first,
            and calls quit if it should go ahead. A page that is not loaded has nothing to lose. */
        void systemRequestedQuit() override
        {
            if (host != nullptr && host->mustAskBeforeClosing())
            {
                host->requestClose();
                return;
            }
            quit();
        }

        void shutdown() override
        {
            if (host == nullptr)
                return; // --version and the tests open nothing and log nothing

            mainWindow.reset();
            host->setProjects (nullptr);
            host->setSamples (nullptr);
            // The host first: it tells a file being read to stop, so the thread need not wait for it.
            samples.reset();
            sampleFiles.reset();
            files.reset(); // finishes any save in progress
            projects.reset();
            host.reset();
            transport.reset();
            projection.reset();
            engine.reset();
            if (checkFolder != nullptr)
                checkFolder->getFile().deleteRecursively();
            checkFolder.reset();
            if (simulatedSettings != nullptr)
                simulatedSettings->getFile().deleteRecursively();
            simulatedSettings.reset();
            log ("Quit");
            stopLog();
        }

    private:
        /** --bridge-check: the page runs its self-check and reports it. Then the window is closed
            the way its close button closes it, so the run also shows the process ends with it. */
        void startBridgeCheck()
        {
            setApplicationReturnValue (1);

            host->onSelfCheckDone = [this] (bool passed)
            {
                log (passed ? "PASS bridge check: every message crossed the bridge both ways" : "FAIL bridge check");
                setApplicationReturnValue (passed ? 0 : 1);

                // After the page's call has been answered.
                juce::MessageManager::callAsync (
                    [this]
                    {
                        log ("Closing the window");
                        if (mainWindow != nullptr)
                            mainWindow->closeButtonPressed();
                    });
            };

            // A page that never reports must not hang a test run. Start-up took up to 13 s on CI runners.
            juce::Timer::callAfterDelay (120000,
                                         [this]
                                         {
                                             log ("FAIL bridge check: the page did not report within 120 s");
                                             quitWith (1);
                                         });
        }

        void quitWith (int exitCode)
        {
            setApplicationReturnValue (exitCode);
            quit();
        }

        std::unique_ptr<juce::TemporaryFile> simulatedSettings;
        std::unique_ptr<juce::TemporaryFile> checkFolder;
        std::unique_ptr<EngineHost> engine;
        std::unique_ptr<EngineProjection> projection;
        std::unique_ptr<EngineTransport> transport;
        std::unique_ptr<BackgroundThread> files;
        std::unique_ptr<ProjectHost> projects;
        std::unique_ptr<BackgroundThread> sampleFiles;
        std::unique_ptr<SampleHost> samples;
        std::unique_ptr<BridgeHost> host;
        std::unique_ptr<MainWindow> mainWindow;
    };
}

START_JUCE_APPLICATION (collabgod::Application)
