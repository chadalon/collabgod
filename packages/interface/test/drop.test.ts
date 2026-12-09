// SPDX-License-Identifier: GPL-3.0-or-later
//
// Files dropped on the timeline (#32, ADR-0024): the paths asked for from WebView2, and a
// web view that gives none telling the person to import instead.

import { BridgeClient, FakeHost } from '@collabgod/bridge';
import { describe, expect, it } from 'vitest';
import { attachDrop, type DropHost, findWebView2, NO_PATHS_HERE, webView2Paths } from '../src/drop';

type Listener = (e: unknown) => void;

/** An element that keeps its listeners, at 100, 50 in the window. */
function element() {
  const listeners = new Map<string, Listener>();
  const el = {
    addEventListener: (type: string, fn: Listener) => listeners.set(type, fn),
    getBoundingClientRect: () => ({ left: 100, top: 50 }),
  } as unknown as HTMLElement;
  const fire = (type: string, types: string[], files: unknown[] = []) => {
    let prevented = false;
    const event = {
      clientX: 400,
      clientY: 150,
      dataTransfer: { types, files, dropEffect: 'none' },
      preventDefault: () => (prevented = true),
    };
    listeners.get(type)?.(event);
    return { prevented, event };
  };
  return { el, fire };
}

function recorder() {
  const log: string[] = [];
  const host: DropHost = {
    hover: (at) => log.push(at === undefined ? 'hover off' : `hover ${at.x},${at.y}`),
    dropped: (paths, x, y) => log.push(`dropped ${paths.join('|')} at ${x},${y}`),
    notice: (text) => log.push(`notice ${text}`),
  };
  return { log, host };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('dropping files', () => {
  it('shows where files would land while they are dragged over, and leaves other drags alone', () => {
    const { el, fire } = element();
    const { log, host } = recorder();
    attachDrop(el, host, undefined);
    const over = fire('dragover', ['Files']);
    expect(over.prevented).toBe(true);
    expect(over.event.dataTransfer.dropEffect).toBe('copy');
    expect(fire('dragover', ['text/plain']).prevented).toBe(false);
    fire('dragleave', []);
    expect(log).toEqual(['hover 300,100', 'hover off']);
  });

  it('asks the app for the paths, and adds the files where they were dropped', async () => {
    const { el, fire } = element();
    const { log, host } = recorder();
    const asked: unknown[] = [];
    attachDrop(el, host, (files) => {
      asked.push(...Array.from(files));
      return Promise.resolve(['C:\\Samples\\kick.wav']);
    });
    expect(fire('drop', ['Files'], ['kick-file']).prevented).toBe(true);
    await settle();
    expect(asked).toEqual(['kick-file']);
    expect(log).toEqual(['hover off', 'dropped C:\\Samples\\kick.wav at 300,100']);
  });

  it('tells the person to import when the web view gives no paths', async () => {
    const without = element();
    const first = recorder();
    attachDrop(without.el, first.host, undefined);
    without.fire('drop', ['Files'], ['kick-file']);
    expect(first.log).toEqual(['hover off', `notice ${NO_PATHS_HERE}`]);

    const empty = element();
    const second = recorder();
    attachDrop(empty.el, second.host, () => Promise.resolve([]));
    empty.fire('drop', ['Files'], ['kick-file']);
    await settle();
    expect(second.log).toEqual(['hover off', `notice ${NO_PATHS_HERE}`]);
  });

  it('finds WebView2 only where it can post File objects', () => {
    const webview = { postMessageWithAdditionalObjects: () => undefined };
    expect(findWebView2({ chrome: { webview } })).toBe(webview);
    expect(findWebView2({ chrome: { webview: { postMessage: () => undefined } } })).toBeUndefined();
    expect(findWebView2({})).toBeUndefined();
    expect(findWebView2(undefined)).toBeUndefined();
  });

  it("posts droppedFiles with the files as JUCE's own message, and answers with the paths the app read", async () => {
    // The app, with the WebView2 patch: the files' paths are filled into the call's parameter.
    const host = new FakeHost({ handlers: { droppedFiles: (p) => ({ paths: p.files }) } });
    const client = new BridgeClient(host);
    const posted: { message: string; objects: unknown[] }[] = [];
    const webview = {
      postMessageWithAdditionalObjects: (message: string, objects: ArrayLike<unknown>) => {
        posted.push({ message, objects: Array.from(objects) });
        const { eventId, payload } = JSON.parse(message) as {
          eventId: string;
          payload: { params: [{ files: string[] }] };
        };
        payload.params[0].files = ['C:\\Samples\\kick.wav'];
        host.emitEvent(eventId, payload);
      },
    };
    expect(await webView2Paths(client, webview, ['kick-file'])).toEqual(['C:\\Samples\\kick.wav']);
    expect(posted[0]?.objects).toEqual(['kick-file']);
  });
});
