// CollabGod. Copyright (C) 2026 chadalon and contributors.
// SPDX-License-Identifier: GPL-3.0-or-later
//
// The replacements behind the audio thread's rule check (RealtimeCheck.h, docs/realtime.md).
// Each one tells the check what it is about to do, then does exactly what the original does.
//
// - Linux with glibc: the C library's allocation functions, mutexes, read-write and spin locks,
//   condition variables, semaphores, sleeping, yielding, joining and opening files. A function
//   defined in the executable takes the place of the C library's for the whole process, JUCE,
//   Tracktion Engine and the system's libraries included. Allocation goes on to glibc's own
//   allocator (__libc_malloc and the rest), the others to the next definition (dlsym RTLD_NEXT).
// - Windows and macOS: C++'s operator new and delete, which the standard lets a program
//   replace. Their C library and locks cannot be replaced this way.
//
// Built only with COLLABGOD_REALTIME_CHECKS (on by default; app/CMakeLists.txt). Turn it off for
// a build with AddressSanitizer or another tool that replaces malloc itself.
//
// No JUCE here, and nothing that allocates or locks: this runs inside malloc.

// Before any system header: glibc's fortified and 64-bit-offset wrappers rename or inline open
// and fopen, and the definitions below must be the plain functions.
#undef _FORTIFY_SOURCE
#undef _FILE_OFFSET_BITS

#include "RealtimeCheck.h"

#if COLLABGOD_REALTIME_CHECKS

# include <cstddef>
# include <cstdlib>
# include <new>

# if COLLABGOD_REALTIME_LIBC_HOOKS

#  include <atomic>
#  include <cerrno>
#  include <cstdarg>
#  include <cstdio>
#  include <ctime>
#  include <dlfcn.h>
#  include <fcntl.h>
#  include <malloc.h>
#  include <pthread.h>
#  include <sched.h>
#  include <semaphore.h>
#  include <unistd.h>

// NOLINTBEGIN(bugprone-reserved-identifier,cert-dcl37-c,cert-dcl51-cpp,readability-inconsistent-declaration-parameter-name,misc-use-internal-linkage,cert-dcl50-cpp)
// The C library's names are the point here, reserved or not, and their declarations are glibc's.

extern "C"
{
    // glibc's own allocator, under the names it exports for replacements like this one.
    void* __libc_malloc (std::size_t);
    void __libc_free (void*);
    void* __libc_calloc (std::size_t, std::size_t);
    void* __libc_realloc (void*, std::size_t);
    void* __libc_memalign (std::size_t, std::size_t);
    void* __libc_valloc (std::size_t);
    void* __libc_pvalloc (std::size_t);
}

namespace
{
    using collabgod::realtime::broke;
    using collabgod::realtime::Rule;

    /** The next definition of `name` after this executable's: the C library's. Looked up once.
        dlsym does not take any lock replaced here (glibc's loader uses its own). */
    template<typename Fn>
    Fn next (std::atomic<Fn>& cache, const char* name, const char* version = nullptr) noexcept
    {
        auto fn = cache.load (std::memory_order_acquire);
        if (fn == nullptr)
        {
            // A function glibc keeps in two versions gets the one asked for, where the C library
            // has it, so it can never be the old one by mistake (libfaketime does the same).
            if (version != nullptr)
                fn = reinterpret_cast<Fn> (dlvsym (RTLD_NEXT, name, version));
            if (fn == nullptr)
                fn = reinterpret_cast<Fn> (dlsym (RTLD_NEXT, name));
            if (fn == nullptr)
                std::abort(); // the C library has no such function: nothing sensible to do
            cache.store (fn, std::memory_order_release);
        }
        return fn;
    }

    /** open reads its third argument only when it makes a file. */
    mode_t modeArgument (int flags, va_list& args)
    {
        return (flags & O_CREAT) != 0 || (flags & O_TMPFILE) == O_TMPFILE ? static_cast<mode_t> (va_arg (args, int))
                                                                          : 0;
    }

#  define COLLABGOD_NEXT(type, name)                                                                                   \
      static std::atomic<type> cache_##name { nullptr };                                                               \
      const auto real_##name = next (cache_##name, #name)

// For the condition variables, which glibc keeps in two versions on x86-64: the current one,
// GLIBC_2.3.2, and a compatibility one for programs built before it, which must never be given a
// condition variable made by the current one. On other processors there is only one, and this
// finds it by name.
#  define COLLABGOD_NEXT_CURRENT_CONDVAR(type, name)                                                                   \
      static std::atomic<type> cache_##name { nullptr };                                                               \
      const auto real_##name = next (cache_##name, #name, "GLIBC_2.3.2")
}

extern "C"
{
    //==============================================================================
    // Memory

    void* malloc (std::size_t size) noexcept
    {
        broke (Rule::allocate);
        return __libc_malloc (size);
    }

    void free (void* p) noexcept
    {
        if (p != nullptr)
            broke (Rule::free);
        __libc_free (p);
    }

    void* calloc (std::size_t n, std::size_t size) noexcept
    {
        broke (Rule::allocate);
        return __libc_calloc (n, size);
    }

    void* realloc (void* p, std::size_t size) noexcept
    {
        broke (Rule::allocate);
        return __libc_realloc (p, size);
    }

    void* reallocarray (void* p, std::size_t n, std::size_t size) noexcept
    {
        std::size_t total = 0;
        if (__builtin_mul_overflow (n, size, &total))
        {
            errno = ENOMEM;
            return nullptr;
        }
        return realloc (p, total);
    }

    void* memalign (std::size_t alignment, std::size_t size) noexcept
    {
        broke (Rule::allocate);
        return __libc_memalign (alignment, size);
    }

    void* aligned_alloc (std::size_t alignment, std::size_t size) noexcept
    {
        broke (Rule::allocate);
        return __libc_memalign (alignment, size);
    }

    int posix_memalign (void** out, std::size_t alignment, std::size_t size) noexcept
    {
        if (alignment % sizeof (void*) != 0 || (alignment & (alignment - 1)) != 0 || alignment == 0)
            return EINVAL;

        broke (Rule::allocate);
        void* p = __libc_memalign (alignment, size);
        if (p == nullptr)
            return ENOMEM;
        *out = p;
        return 0;
    }

    void* valloc (std::size_t size) noexcept
    {
        broke (Rule::allocate);
        return __libc_valloc (size);
    }

    void* pvalloc (std::size_t size) noexcept
    {
        broke (Rule::allocate);
        return __libc_pvalloc (size);
    }

    //==============================================================================
    // Locks. Trying a lock (pthread_mutex_trylock) never waits and is allowed.

    int pthread_mutex_lock (pthread_mutex_t* m) noexcept
    {
        COLLABGOD_NEXT (int (*) (pthread_mutex_t*), pthread_mutex_lock);
        broke (Rule::lock);
        return real_pthread_mutex_lock (m);
    }

    int pthread_mutex_timedlock (pthread_mutex_t* m, const timespec* t) noexcept
    {
        COLLABGOD_NEXT (int (*) (pthread_mutex_t*, const timespec*), pthread_mutex_timedlock);
        broke (Rule::lock);
        return real_pthread_mutex_timedlock (m, t);
    }

    int pthread_mutex_clocklock (pthread_mutex_t* m, clockid_t clock, const timespec* t) noexcept
    {
        COLLABGOD_NEXT (int (*) (pthread_mutex_t*, clockid_t, const timespec*), pthread_mutex_clocklock);
        broke (Rule::lock);
        return real_pthread_mutex_clocklock (m, clock, t);
    }

    int pthread_rwlock_rdlock (pthread_rwlock_t* l) noexcept
    {
        COLLABGOD_NEXT (int (*) (pthread_rwlock_t*), pthread_rwlock_rdlock);
        broke (Rule::lock);
        return real_pthread_rwlock_rdlock (l);
    }

    int pthread_rwlock_wrlock (pthread_rwlock_t* l) noexcept
    {
        COLLABGOD_NEXT (int (*) (pthread_rwlock_t*), pthread_rwlock_wrlock);
        broke (Rule::lock);
        return real_pthread_rwlock_wrlock (l);
    }

    int pthread_rwlock_timedrdlock (pthread_rwlock_t* l, const timespec* t) noexcept
    {
        COLLABGOD_NEXT (int (*) (pthread_rwlock_t*, const timespec*), pthread_rwlock_timedrdlock);
        broke (Rule::lock);
        return real_pthread_rwlock_timedrdlock (l, t);
    }

    int pthread_rwlock_timedwrlock (pthread_rwlock_t* l, const timespec* t) noexcept
    {
        COLLABGOD_NEXT (int (*) (pthread_rwlock_t*, const timespec*), pthread_rwlock_timedwrlock);
        broke (Rule::lock);
        return real_pthread_rwlock_timedwrlock (l, t);
    }

    int pthread_rwlock_clockrdlock (pthread_rwlock_t* l, clockid_t clock, const timespec* t) noexcept
    {
        COLLABGOD_NEXT (int (*) (pthread_rwlock_t*, clockid_t, const timespec*), pthread_rwlock_clockrdlock);
        broke (Rule::lock);
        return real_pthread_rwlock_clockrdlock (l, clock, t);
    }

    int pthread_rwlock_clockwrlock (pthread_rwlock_t* l, clockid_t clock, const timespec* t) noexcept
    {
        COLLABGOD_NEXT (int (*) (pthread_rwlock_t*, clockid_t, const timespec*), pthread_rwlock_clockwrlock);
        broke (Rule::lock);
        return real_pthread_rwlock_clockwrlock (l, clock, t);
    }

    int pthread_spin_lock (pthread_spinlock_t* l) noexcept
    {
        COLLABGOD_NEXT (int (*) (pthread_spinlock_t*), pthread_spin_lock);
        broke (Rule::lock);
        return real_pthread_spin_lock (l);
    }

    //==============================================================================
    // Waiting

    int pthread_cond_wait (pthread_cond_t* c, pthread_mutex_t* m)
    {
        COLLABGOD_NEXT_CURRENT_CONDVAR (int (*) (pthread_cond_t*, pthread_mutex_t*), pthread_cond_wait);
        broke (Rule::wait);
        return real_pthread_cond_wait (c, m);
    }

    int pthread_cond_timedwait (pthread_cond_t* c, pthread_mutex_t* m, const timespec* t)
    {
        COLLABGOD_NEXT_CURRENT_CONDVAR (int (*) (pthread_cond_t*, pthread_mutex_t*, const timespec*),
                                        pthread_cond_timedwait);
        broke (Rule::wait);
        return real_pthread_cond_timedwait (c, m, t);
    }

    int pthread_cond_clockwait (pthread_cond_t* c, pthread_mutex_t* m, clockid_t clock, const timespec* t)
    {
        // What std::condition_variable's timed waits call with glibc 2.30 and newer.
        COLLABGOD_NEXT (int (*) (pthread_cond_t*, pthread_mutex_t*, clockid_t, const timespec*),
                        pthread_cond_clockwait);
        broke (Rule::wait);
        return real_pthread_cond_clockwait (c, m, clock, t);
    }

    int pthread_join (pthread_t thread, void** result)
    {
        COLLABGOD_NEXT (int (*) (pthread_t, void**), pthread_join);
        broke (Rule::wait);
        return real_pthread_join (thread, result);
    }

    int sem_wait (sem_t* s)
    {
        COLLABGOD_NEXT (int (*) (sem_t*), sem_wait);
        broke (Rule::wait);
        return real_sem_wait (s);
    }

    int sem_timedwait (sem_t* s, const timespec* t)
    {
        COLLABGOD_NEXT (int (*) (sem_t*, const timespec*), sem_timedwait);
        broke (Rule::wait);
        return real_sem_timedwait (s, t);
    }

    int sem_clockwait (sem_t* s, clockid_t clock, const timespec* t)
    {
        COLLABGOD_NEXT (int (*) (sem_t*, clockid_t, const timespec*), sem_clockwait);
        broke (Rule::wait);
        return real_sem_clockwait (s, clock, t);
    }

    int sched_yield() noexcept
    {
        COLLABGOD_NEXT (int (*)(), sched_yield);
        broke (Rule::wait);
        return real_sched_yield();
    }

    int nanosleep (const timespec* t, timespec* left)
    {
        COLLABGOD_NEXT (int (*) (const timespec*, timespec*), nanosleep);
        broke (Rule::wait);
        return real_nanosleep (t, left);
    }

    int clock_nanosleep (clockid_t clock, int flags, const timespec* t, timespec* left)
    {
        COLLABGOD_NEXT (int (*) (clockid_t, int, const timespec*, timespec*), clock_nanosleep);
        broke (Rule::wait);
        return real_clock_nanosleep (clock, flags, t, left);
    }

    int usleep (useconds_t us)
    {
        COLLABGOD_NEXT (int (*) (useconds_t), usleep);
        broke (Rule::wait);
        return real_usleep (us);
    }

    unsigned int sleep (unsigned int seconds)
    {
        COLLABGOD_NEXT (unsigned int (*) (unsigned int), sleep);
        broke (Rule::wait);
        return real_sleep (seconds);
    }

    //==============================================================================
    // Opening files

    int open (const char* path, int flags, ...)
    {
        COLLABGOD_NEXT (int (*) (const char*, int, ...), open);
        va_list args;
        va_start (args, flags);
        const auto mode = modeArgument (flags, args);
        va_end (args);
        broke (Rule::openFile);
        return real_open (path, flags, mode);
    }

    int open64 (const char* path, int flags, ...)
    {
        COLLABGOD_NEXT (int (*) (const char*, int, ...), open64);
        va_list args;
        va_start (args, flags);
        const auto mode = modeArgument (flags, args);
        va_end (args);
        broke (Rule::openFile);
        return real_open64 (path, flags, mode);
    }

    int openat (int dir, const char* path, int flags, ...)
    {
        COLLABGOD_NEXT (int (*) (int, const char*, int, ...), openat);
        va_list args;
        va_start (args, flags);
        const auto mode = modeArgument (flags, args);
        va_end (args);
        broke (Rule::openFile);
        return real_openat (dir, path, flags, mode);
    }

    int openat64 (int dir, const char* path, int flags, ...)
    {
        COLLABGOD_NEXT (int (*) (int, const char*, int, ...), openat64);
        va_list args;
        va_start (args, flags);
        const auto mode = modeArgument (flags, args);
        va_end (args);
        broke (Rule::openFile);
        return real_openat64 (dir, path, flags, mode);
    }

    FILE* fopen (const char* path, const char* mode)
    {
        COLLABGOD_NEXT (FILE * (*) (const char*, const char*), fopen);
        broke (Rule::openFile);
        return real_fopen (path, mode);
    }

    FILE* fopen64 (const char* path, const char* mode)
    {
        COLLABGOD_NEXT (FILE * (*) (const char*, const char*), fopen64);
        broke (Rule::openFile);
        return real_fopen64 (path, mode);
    }
}

#  undef COLLABGOD_NEXT
#  undef COLLABGOD_NEXT_CURRENT_CONDVAR

// NOLINTEND(bugprone-reserved-identifier,cert-dcl37-c,cert-dcl51-cpp,readability-inconsistent-declaration-parameter-name,misc-use-internal-linkage,cert-dcl50-cpp)

# else // ! COLLABGOD_REALTIME_LIBC_HOOKS

//==============================================================================
// operator new and delete, replaced as the standard allows ([replacement.functions]). The aligned
// forms are not replaced: the Mac build turns aligned allocation off (app/CMakeLists.txt), and
// they are rare. They still allocate; the check does not see them.

namespace
{
    void* allocate (std::size_t size)
    {
        collabgod::realtime::broke (collabgod::realtime::Rule::allocate);
        if (size == 0)
            size = 1;

        for (;;)
        {
            if (void* p = std::malloc (size))
                return p;
            auto handler = std::get_new_handler();
            if (handler == nullptr)
                throw std::bad_alloc();
            handler();
        }
    }

    void* allocateNoThrow (std::size_t size) noexcept
    {
        try
        {
            return allocate (size);
        }
        catch (...)
        {
            return nullptr;
        }
    }

    void release (void* p) noexcept
    {
        if (p == nullptr)
            return;
        collabgod::realtime::broke (collabgod::realtime::Rule::free);
        std::free (p);
    }
}

// NOLINTBEGIN(misc-new-delete-overloads)
void* operator new (std::size_t size)
{
    return allocate (size);
}
void* operator new[] (std::size_t size)
{
    return allocate (size);
}
void* operator new (std::size_t size, const std::nothrow_t&) noexcept
{
    return allocateNoThrow (size);
}
void* operator new[] (std::size_t size, const std::nothrow_t&) noexcept
{
    return allocateNoThrow (size);
}
void operator delete (void* p) noexcept
{
    release (p);
}
void operator delete[] (void* p) noexcept
{
    release (p);
}
void operator delete (void* p, std::size_t) noexcept
{
    release (p);
}
void operator delete[] (void* p, std::size_t) noexcept
{
    release (p);
}
void operator delete (void* p, const std::nothrow_t&) noexcept
{
    release (p);
}
void operator delete[] (void* p, const std::nothrow_t&) noexcept
{
    release (p);
}
// NOLINTEND(misc-new-delete-overloads)

# endif
#endif
