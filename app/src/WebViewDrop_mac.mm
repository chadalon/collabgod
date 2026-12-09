// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Takes a drop of files from WKWebView before the page sees it, so the app has their paths (#32,
// ADR-0024). WebKit gives the page File objects with no path, and has no way to ask for one.
//
// JUCE makes the WKWebView itself, of a class of its own. Its instance is given a subclass of
// that class, made here at run time, as Key-Value Observing does: the drag still goes to WebKit
// as it moves, so the page can show where the files would land, and the drop itself comes here.

// System headers first, as JUCE's own .mm files do: WebKit brings in Carbon, which
// declares a global Component.
#import <objc/runtime.h>
#import <WebKit/WebKit.h>

#include "WebViewDrop.h"

#include <map>
#include <string>

namespace collabgod
{
    namespace
    {
        /** One handler for each web view given one. */
        std::map<const void*, FilesDroppedHandler>& handlers()
        {
            static std::map<const void*, FilesDroppedHandler> map;
            return map;
        }

        /** The file URLs being dragged, if any. */
        NSArray<NSURL*>* draggedFiles (id<NSDraggingInfo> info)
        {
            return [[info draggingPasteboard] readObjectsForClasses:@[ [NSURL class] ]
                                                            options:@{
                                                                NSPasteboardURLReadingFileURLsOnlyKey : @YES
                                                            }];
        }

        /** Each drop-taking subclass, and the class it was made from. */
        std::map<Class, Class>& originals()
        {
            static std::map<Class, Class> map;
            return map;
        }

        /** The class this view's own class was given in place of. Found from the subclass made here,
            not as the view's class's superclass: something else, such as Key-Value Observing, may
            have given the view a subclass of its own on top, and calling that would call these
            methods again, without end. */
        Class originalClass (id self)
        {
            for (Class c = object_getClass (self); c != nil; c = class_getSuperclass (c))
                if (const auto found = originals().find (c); found != originals().end())
                    return found->second;
            return class_getSuperclass (object_getClass (self));
        }

        NSDragOperation callDragging (id self, SEL selector, id<NSDraggingInfo> info)
        {
            using Fn = NSDragOperation (*) (id, SEL, id<NSDraggingInfo>);
            return reinterpret_cast<Fn> (class_getMethodImplementation (originalClass (self), selector)) (
                self, selector, info);
        }

        /** WebKit says what the page would do with the drag; files are copied whatever the page says,
            since the page never gets them. */
        NSDragOperation draggingEntered (id self, SEL selector, id<NSDraggingInfo> info)
        {
            const auto operation = callDragging (self, selector, info);
            return operation == NSDragOperationNone && draggedFiles (info).count > 0 ? NSDragOperationCopy : operation;
        }

        BOOL performDragOperation (id self, SEL selector, id<NSDraggingInfo> info)
        {
            NSArray<NSURL*>* files = draggedFiles (info);
            const auto found = handlers().find ((__bridge const void*) self);
            if (files.count == 0 || found == handlers().end() || found->second == nullptr)
            {
                using Fn = BOOL (*) (id, SEL, id<NSDraggingInfo>);
                return reinterpret_cast<Fn> (class_getMethodImplementation (originalClass (self), selector)) (
                    self, selector, info);
            }

            // The drag leaves WebKit as if it had gone elsewhere, so the page stops showing it.
            using Exit = void (*) (id, SEL, id<NSDraggingInfo>);
            const SEL exited = @selector (draggingExited:);
            reinterpret_cast<Exit> (class_getMethodImplementation (originalClass (self), exited)) (self, exited, info);

            NSView* view = self;
            auto where = [view convertPoint:[info draggingLocation] fromView:nil];
            if (! view.isFlipped)
                where.y = view.bounds.size.height - where.y;

            juce::StringArray paths;
            for (NSURL* url in files)
                if (url.fileURL && url.path != nil)
                    paths.add (juce::String::fromUTF8 (url.path.UTF8String));

            const auto handler = found->second;
            const auto point = juce::Point<float> ((float) where.x, (float) where.y);
            // After AppKit has finished the drop, not inside it.
            dispatch_async (dispatch_get_main_queue(), ^{
              handler (paths, point);
            });
            return YES;
        }

        constexpr const char* prefix = "CollabGodDropTaking_";

        /** The subclass of `original` that takes drops, made the first time it is needed; `original`
            itself if it is one already. */
        Class dropTakingClass (Class original)
        {
            if (originals().count (original) > 0)
                return original;
            const auto name = juce::String (prefix) + class_getName (original);
            if (Class existing = objc_getClass (name.toRawUTF8()))
                return originals().count (existing) > 0 ? existing : nil;

            Class subclass = objc_allocateClassPair (original, name.toRawUTF8(), 0);
            if (subclass == nil)
                return nil;
            const auto operationTypes = std::string (@encode (NSDragOperation)) + "@:@";
            const auto boolTypes = std::string (@encode (BOOL)) + "@:@";
            class_addMethod (subclass, @selector (draggingEntered:), (IMP) draggingEntered, operationTypes.c_str());
            class_addMethod (subclass, @selector (draggingUpdated:), (IMP) draggingEntered, operationTypes.c_str());
            class_addMethod (subclass, @selector (performDragOperation:), (IMP) performDragOperation,
                             boolTypes.c_str());
            objc_registerClassPair (subclass);
            originals()[subclass] = original;
            return subclass;
        }
    }

    void takeFileDrops (juce::WebBrowserComponent& browser, const FilesDroppedHandler& handler)
    {
        // JUCE hosts the WKWebView in an NSViewComponent, the browser's only child.
        for (auto* child : browser.getChildren())
        {
            auto* host = dynamic_cast<juce::NSViewComponent*> (child);
            if (host == nullptr)
                continue;

            auto* view = static_cast<NSView*> (host->getView());
            if (view == nil || ! [view isKindOfClass:[WKWebView class]])
                continue;

            if (handler == nullptr)
            {
                handlers().erase ((__bridge const void*) view);
                continue;
            }
            if (Class subclass = dropTakingClass (object_getClass (view)))
            {
                if (object_getClass (view) != subclass)
                    object_setClass (view, subclass);
                handlers()[(__bridge const void*) view] = handler;
            }
        }
    }
}
