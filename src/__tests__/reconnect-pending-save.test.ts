import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as Y from "yjs";
import { addDocCalls, setDocCalls } from "./_mocks/firestore";
import {
  createTestProvider,
  decodeSavedDoc,
  flushMicrotasks,
  markServerReady,
  TEST_PATH,
} from "./helpers";

const RECONNECT_DELAY_MS = 200;

function writeCount() {
  return setDocCalls.length + addDocCalls.length;
}

async function createReadyProvider() {
  const created = await createTestProvider({
    maxWaitTime: 500,
    maxWaitFirestoreTime: 2000,
  });
  await markServerReady(TEST_PATH);
  const saving: boolean[] = [];
  created.provider.onSaving = (status) => saving.push(status);
  return { ...created, saving };
}

describe("mesh reconnect with a pending save", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("still writes an edit whose Firestore save was scheduled", async () => {
    const { provider, ydoc, saving } = await createReadyProvider();
    ydoc.getText("script").insert(0, "last edit");
    await vi.advanceTimersByTimeAsync(600);
    expect(saving).toEqual([true]);

    provider.reconnect();
    await vi.advanceTimersByTimeAsync(RECONNECT_DELAY_MS);
    expect(writeCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(5000);
    await flushMicrotasks();

    expect(writeCount()).toBe(1);
    expect(saving).toEqual([true, false]);
    const saved: Y.Doc = decodeSavedDoc(setDocCalls[0].data);
    expect(saved.getText("script").toString()).toBe("last edit");
  });

  it("still writes an edit that was waiting in the peer cache", async () => {
    const { provider, ydoc, saving } = await createReadyProvider();
    provider.reconnect();
    await vi.advanceTimersByTimeAsync(RECONNECT_DELAY_MS - 50);
    ydoc.getText("script").insert(0, "last edit");
    await vi.advanceTimersByTimeAsync(50);
    expect(saving).toEqual([]);

    await vi.advanceTimersByTimeAsync(5000);
    await flushMicrotasks();

    expect(writeCount()).toBe(1);
    expect(saving).toEqual([true, false]);
  });
});
