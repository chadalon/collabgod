// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later

#pragma once

#include <atomic>
#include <cstddef>
#include <type_traits>
#include <utility>
#include <vector>

namespace collabgod
{
    /**
        A fixed-size queue from one thread to one other, which never locks, allocates or waits
        (#28, docs/realtime.md). This is how messages reach the audio thread and how the audio
        thread reports back: the message thread pushes and the audio thread pops, or the other
        way round. One queue carries one direction; two directions need two queues.

        - Exactly one thread pushes and exactly one thread pops. Which threads those are may
          change only while nothing is using the queue (a device restart, say).
        - Messages are plain data (trivially copyable): numbers, ids, and pointers to objects
          made on the message thread. Anything that would allocate when copied (juce::String,
          std::function, std::vector) cannot be a message.
        - push and pop never wait. A full queue refuses the message and returns false; an empty
          one returns false. What to do then is the caller's: the audio thread drops what it
          cannot send and counts it, and the message thread tries again on its next tick.

        The constructor allocates, so make the queue before the audio thread uses it, on the
        message thread, with room for the worst burst it has to absorb.
    */
    template<typename Message>
    class RealtimeQueue
    {
        static_assert (std::is_trivially_copyable_v<Message>,
                       "A message must copy without allocating: plain data or a pointer (docs/realtime.md)");
        static_assert (std::atomic<std::size_t>::is_always_lock_free);

    public:
        /** Room for at least `minimumCapacity` messages, rounded up to a power of two. */
        explicit RealtimeQueue (std::size_t minimumCapacity)
            : slots (roundUpToPowerOfTwo (minimumCapacity)),
              mask (slots.size() - 1)
        {
        }

        RealtimeQueue (const RealtimeQueue&) = delete;
        RealtimeQueue& operator= (const RealtimeQueue&) = delete;
        RealtimeQueue (RealtimeQueue&&) = delete;
        RealtimeQueue& operator= (RealtimeQueue&&) = delete;
        ~RealtimeQueue() = default;

        /** Producer thread only. False, and nothing queued, if the queue is full. */
        bool push (const Message& message) noexcept
        {
            const auto tail = writeIndex.load (std::memory_order_relaxed);

            if (tail - cachedReadIndex == slots.size())
            {
                cachedReadIndex = readIndex.load (std::memory_order_acquire);
                if (tail - cachedReadIndex == slots.size())
                    return false;
            }

            slots[tail & mask] = message;
            writeIndex.store (tail + 1, std::memory_order_release);
            return true;
        }

        /** Consumer thread only. False, and `message` untouched, if the queue is empty. */
        bool pop (Message& message) noexcept
        {
            const auto head = readIndex.load (std::memory_order_relaxed);

            if (head == cachedWriteIndex)
            {
                cachedWriteIndex = writeIndex.load (std::memory_order_acquire);
                if (head == cachedWriteIndex)
                    return false;
            }

            message = slots[head & mask];
            readIndex.store (head + 1, std::memory_order_release);
            return true;
        }

        /** Pops everything queued now, oldest first. Consumer thread only. Returns how many. */
        template<typename Fn>
        std::size_t popAll (Fn fn) noexcept (noexcept (std::declval<Fn&>() (std::declval<Message&>())))
        {
            std::size_t n = 0;
            Message message;
            while (pop (message))
            {
                fn (message);
                ++n;
            }
            return n;
        }

        std::size_t capacity() const noexcept { return slots.size(); }

        /** How many are queued. Exact only when neither thread is using the queue; a hint otherwise. */
        std::size_t sizeApprox() const noexcept
        {
            // The read index first: the write index only grows and is never behind it, so the
            // difference cannot wrap below zero, whichever thread moves in between.
            const auto read = readIndex.load (std::memory_order_acquire);
            return writeIndex.load (std::memory_order_acquire) - read;
        }

    private:
        static std::size_t roundUpToPowerOfTwo (std::size_t n)
        {
            std::size_t size = 1;
            while (size < n)
                size <<= 1;
            return size;
        }

        // Larger than a cache line on every machine we build for (128 bytes on Apple silicon),
        // so the two threads' indices never share one. Padding rather than alignas: an
        // over-aligned type needs aligned new, which the Mac build turns off (app/CMakeLists.txt).
        static constexpr std::size_t separation = 128;

        std::vector<Message> slots;
        const std::size_t mask;

        // The indices count up for ever and wrap at the size of size_t; only their difference
        // and their low bits are used, so wrapping is harmless.
        char padBefore[separation] {};
        std::atomic<std::size_t> writeIndex { 0 }; // written by the producer
        std::size_t cachedReadIndex = 0; // the producer's last look at readIndex
        char padBetween[separation] {};
        std::atomic<std::size_t> readIndex { 0 }; // written by the consumer
        std::size_t cachedWriteIndex = 0; // the consumer's last look at writeIndex
        char padAfter[separation] {};
    };
}
