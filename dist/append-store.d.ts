import { Bytes, Firestore } from "@firebase/firestore";
export declare const UPDATES_SUBCOLLECTION = "updates";
export declare const DEFAULT_EPOCH_FIELD = "contentGeneration";
export declare const SNAPSHOT_SV_FIELD = "snapshotSV";
export declare const SNAPSHOT_BACKEND_FIELD = "snapshotBackend";
export declare const CONTENT_STORAGE_PATH_FIELD = "contentStoragePath";
export declare const CONTENT_STORAGE_GENERATION_FIELD = "contentStorageGeneration";
export declare const CONTENT_GZIP_BYTES_FIELD = "contentGzipBytes";
export declare const CONTENT_RAW_BYTES_FIELD = "contentRawBytes";
export declare const SNAPSHOT_BACKEND_STORAGE = "storage";
export declare const DEFAULT_FOLD_UPDATE_THRESHOLD = 20;
export declare const DEFAULT_FOLD_BYTES_FRACTION = 0.5;
export type SnapshotMeta = {
    path: string;
    generation?: string;
    gzipBytes?: number;
    rawBytes?: number;
};
export type SnapshotStore = {
    /** Return inflated Yjs update bytes (Y.encodeStateAsUpdate). */
    read(meta: SnapshotMeta): Promise<Uint8Array>;
    /** Persist snapshot bytes; may gzip internally. */
    write(bytes: Uint8Array): Promise<SnapshotMeta>;
    /**
     * When the shard doc has no `contentStoragePath`, try the store's
     * conventional object for `epoch` (packed `canvas-bodies`
     * `{contentGeneration}.yjs.gz`, then epoch 0). `null` means absent —
     * first write. Must not throw for a missing object.
     */
    readDefault?(opts?: {
        epoch?: number | null;
    }): Promise<{
        bytes: Uint8Array;
        meta: SnapshotMeta;
    } | null>;
    /**
     * `"merge"`: the shard can still carry an inline `content` snapshot from
     * before it had this store (DEV-353). Hydrate applies it, and a fold unions
     * it, drops the field, and commits only if the Storage pointer is the one it
     * read. Unset: inline `content` is ignored (stores that never had it).
     */
    inlineContent?: "merge";
    /**
     * Overflow store (DEV-820): the snapshot stays in inline `content` until its
     * merged size reaches this many bytes, then moves to the store for good.
     * Measured at write time on the union, so a jump past Firestore's cap goes
     * straight to the store. `Infinity`: read and keep folding snapshots that are
     * already in the store, never move one. Needs `inlineContent: "merge"`.
     * Hydrate never probes `readDefault` for such a shard: with no pointer, the
     * inline snapshot (or nothing) is the whole truth. Unset: always the store.
     */
    storeFromBytes?: number;
};
/** True when a snapshot of this size, with no Storage pointer yet, goes to the store. */
export declare function snapshotGoesToStore(store: SnapshotStore | undefined, byteLength: number): boolean;
/** An overflow store that takes a snapshot before `maxContentBytes` is passed. */
export declare function storeLiftsContentCap(store: SnapshotStore | undefined, maxContentBytes: number): boolean;
/** Another writer moved the Storage pointer while this fold ran. */
export declare class SnapshotPointerChangedError extends Error {
    constructor(documentPath: string);
}
export type WriteSnapshotResult = {
    outcome: "written" | "exists";
    snapshotSV?: Uint8Array;
    contentStoragePath?: string;
};
export declare function updatesCollectionPath(documentPath: string): string;
/**
 * Legacy update docs omit `epoch` and must still apply. A numeric epoch
 * applies only when it equals the shard's current epoch.
 */
export declare function updateEpochMatches(docEpoch: unknown, currentEpoch: number): boolean;
export declare class EpochMismatchError extends Error {
    readonly expected: number;
    readonly actual: number;
    constructor(expected: number, actual: number);
}
export declare function isAlreadyExistsError(error: unknown): boolean;
export declare function updateIdFromAlreadyExistsError(error: unknown): string | undefined;
export declare function readBytes(value: unknown): Uint8Array | undefined;
export declare function readSnapshotMeta(data: Record<string, unknown> | undefined, epochField?: string): {
    content?: Uint8Array;
    snapshotSV?: Uint8Array;
    epoch: number;
    snapshotBackend?: string;
    contentStoragePath?: string;
    contentStorageGeneration?: string;
    contentGzipBytes?: number;
    contentRawBytes?: number;
};
export declare function snapshotMetaFromFields(meta: {
    contentStoragePath?: string;
    contentStorageGeneration?: string;
    contentGzipBytes?: number;
    contentRawBytes?: number;
}): SnapshotMeta | undefined;
export declare function snapshotStoreDocFields(meta: SnapshotMeta): Record<string, unknown>;
export type ListedUpdate = {
    id: string;
    update: Uint8Array;
    seq: number;
    clientId?: string;
};
export declare function unionYjsBytes(parts: Array<Uint8Array | undefined | null>): Uint8Array;
export declare function appendUpdate(db: Firestore, documentPath: string, payload: {
    update: Uint8Array;
    seq: number;
    clientId?: string;
    epoch: number;
}): Promise<import("@firebase/firestore").DocumentReference<import("@firebase/firestore").DocumentData, import("@firebase/firestore").DocumentData>>;
export declare function listUpdates(db: Firestore, documentPath: string, epochField?: string): Promise<ListedUpdate[]>;
/**
 * Repair a missing Storage pointer after a successful `readDefault`.
 * Merge-only; no-ops when the shard already has a path or `content`.
 */
export declare function stampSnapshotMeta(opts: {
    db: Firestore;
    documentPath: string;
    meta: SnapshotMeta;
    snapshotSV?: Uint8Array;
}): Promise<void>;
export declare function writeSnapshot(opts: {
    db: Firestore;
    documentPath: string;
    content: Uint8Array;
    documentMapper: (bytes: Bytes) => object;
    snapshotStore?: SnapshotStore;
    expectedEpoch: number;
    epochField?: string;
}): Promise<WriteSnapshotResult>;
export type FoldResult = {
    status: "ok";
    snapshot: Uint8Array;
    byteLength: number;
    kind: "ok" | "warn";
} | {
    status: "abort";
    byteLength: number;
} | {
    status: "empty";
};
export declare function foldUpdates(opts: {
    db: Firestore;
    documentPath: string;
    listed: ListedUpdate[];
    localUpdate: Uint8Array;
    documentMapper: (bytes: Bytes) => object;
    maxContentBytes: number;
    force?: boolean;
    snapshotStore?: SnapshotStore;
    expectedEpoch: number;
    epochField?: string;
}): Promise<FoldResult>;
//# sourceMappingURL=append-store.d.ts.map