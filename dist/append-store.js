var __awaiter = (this && this.__awaiter) || function (thisArg, _arguments, P, generator) {
    function adopt(value) { return value instanceof P ? value : new P(function (resolve) { resolve(value); }); }
    return new (P || (P = Promise))(function (resolve, reject) {
        function fulfilled(value) { try { step(generator.next(value)); } catch (e) { reject(e); } }
        function rejected(value) { try { step(generator["throw"](value)); } catch (e) { reject(e); } }
        function step(result) { result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected); }
        step((generator = generator.apply(thisArg, _arguments || [])).next());
    });
};
import { addDoc, Bytes, collection, deleteField, doc, getDoc, getDocs, runTransaction, serverTimestamp, } from "@firebase/firestore";
import * as Y from "yjs";
import { contentSizeKind } from "./firestore-limits";
export const UPDATES_SUBCOLLECTION = "updates";
export const DEFAULT_EPOCH_FIELD = "contentGeneration";
export const SNAPSHOT_SV_FIELD = "snapshotSV";
export const SNAPSHOT_BACKEND_FIELD = "snapshotBackend";
export const CONTENT_STORAGE_PATH_FIELD = "contentStoragePath";
export const CONTENT_STORAGE_GENERATION_FIELD = "contentStorageGeneration";
export const CONTENT_GZIP_BYTES_FIELD = "contentGzipBytes";
export const CONTENT_RAW_BYTES_FIELD = "contentRawBytes";
export const SNAPSHOT_BACKEND_STORAGE = "storage";
export const DEFAULT_FOLD_UPDATE_THRESHOLD = 20;
export const DEFAULT_FOLD_BYTES_FRACTION = 0.5;
/** True when a snapshot of this size, with no Storage pointer yet, goes to the store. */
export function snapshotGoesToStore(store, byteLength) {
    if (!store)
        return false;
    return store.storeFromBytes === undefined || byteLength >= store.storeFromBytes;
}
/** An overflow store that takes a snapshot before `maxContentBytes` is passed. */
export function storeLiftsContentCap(store, maxContentBytes) {
    return (!!store &&
        (store.storeFromBytes === undefined || store.storeFromBytes <= maxContentBytes));
}
/** Another writer moved the Storage pointer while this fold ran. */
export class SnapshotPointerChangedError extends Error {
    constructor(documentPath) {
        super(`y-fire: snapshot pointer changed during fold (${documentPath})`);
        this.name = "SnapshotPointerChangedError";
    }
}
export function updatesCollectionPath(documentPath) {
    return `${documentPath}/${UPDATES_SUBCOLLECTION}`;
}
/**
 * Legacy update docs omit `epoch` and must still apply. A numeric epoch
 * applies only when it equals the shard's current epoch.
 */
export function updateEpochMatches(docEpoch, currentEpoch) {
    if (typeof docEpoch !== "number")
        return true;
    return docEpoch === currentEpoch;
}
export class EpochMismatchError extends Error {
    constructor(expected, actual) {
        super(`y-fire: epoch mismatch (expected ${expected}, actual ${actual})`);
        this.name = "EpochMismatchError";
        this.expected = expected;
        this.actual = actual;
    }
}
function shardEpoch(data, epochField) {
    const value = data === null || data === void 0 ? void 0 : data[epochField];
    return typeof value === "number" ? value : 0;
}
function assertExpectedShardEpoch(data, expectedEpoch, epochField) {
    const actual = shardEpoch(data, epochField);
    if (actual !== expectedEpoch) {
        throw new EpochMismatchError(expectedEpoch, actual);
    }
}
export function isAlreadyExistsError(error) {
    if (!error || typeof error !== "object")
        return false;
    const code = error.code;
    return code === "already-exists" || code === "firestore/already-exists";
}
function errorMessage(error) {
    if (typeof error === "string")
        return error;
    if (error instanceof Error)
        return error.message;
    if (error &&
        typeof error === "object" &&
        "message" in error &&
        typeof error.message === "string") {
        return error.message;
    }
    return "";
}
export function updateIdFromAlreadyExistsError(error) {
    const message = errorMessage(error).trimEnd();
    const marker = `/${UPDATES_SUBCOLLECTION}/`;
    const idx = message.lastIndexOf(marker);
    if (idx < 0)
        return undefined;
    const rest = message.slice(idx + marker.length);
    const id = rest.split(/[/\s]/)[0];
    return id || undefined;
}
export function readBytes(value) {
    if (!value || typeof value.toUint8Array !== "function") {
        return undefined;
    }
    const bytes = value.toUint8Array();
    return bytes && bytes.byteLength > 0 ? bytes : undefined;
}
export function readSnapshotMeta(data, epochField = DEFAULT_EPOCH_FIELD) {
    const epochValue = data === null || data === void 0 ? void 0 : data[epochField];
    const snapshotBackend = data === null || data === void 0 ? void 0 : data[SNAPSHOT_BACKEND_FIELD];
    const contentStoragePath = data === null || data === void 0 ? void 0 : data[CONTENT_STORAGE_PATH_FIELD];
    const contentStorageGeneration = data === null || data === void 0 ? void 0 : data[CONTENT_STORAGE_GENERATION_FIELD];
    const contentGzipBytes = data === null || data === void 0 ? void 0 : data[CONTENT_GZIP_BYTES_FIELD];
    const contentRawBytes = data === null || data === void 0 ? void 0 : data[CONTENT_RAW_BYTES_FIELD];
    return {
        content: readBytes(data === null || data === void 0 ? void 0 : data.content),
        snapshotSV: readBytes(data === null || data === void 0 ? void 0 : data[SNAPSHOT_SV_FIELD]),
        epoch: typeof epochValue === "number" ? epochValue : 0,
        snapshotBackend: typeof snapshotBackend === "string" ? snapshotBackend : undefined,
        contentStoragePath: typeof contentStoragePath === "string" ? contentStoragePath : undefined,
        contentStorageGeneration: typeof contentStorageGeneration === "string"
            ? contentStorageGeneration
            : undefined,
        contentGzipBytes: typeof contentGzipBytes === "number" ? contentGzipBytes : undefined,
        contentRawBytes: typeof contentRawBytes === "number" ? contentRawBytes : undefined,
    };
}
export function snapshotMetaFromFields(meta) {
    if (!meta.contentStoragePath)
        return undefined;
    return {
        path: meta.contentStoragePath,
        generation: meta.contentStorageGeneration,
        gzipBytes: meta.contentGzipBytes,
        rawBytes: meta.contentRawBytes,
    };
}
function hasExistingSnapshot(data) {
    if (readBytes(data === null || data === void 0 ? void 0 : data.content))
        return true;
    const path = data === null || data === void 0 ? void 0 : data[CONTENT_STORAGE_PATH_FIELD];
    return typeof path === "string" && path.length > 0;
}
export function snapshotStoreDocFields(meta) {
    const fields = {
        [SNAPSHOT_BACKEND_FIELD]: SNAPSHOT_BACKEND_STORAGE,
        [CONTENT_STORAGE_PATH_FIELD]: meta.path,
    };
    if (meta.generation !== undefined) {
        fields[CONTENT_STORAGE_GENERATION_FIELD] = meta.generation;
    }
    if (meta.gzipBytes !== undefined) {
        fields[CONTENT_GZIP_BYTES_FIELD] = meta.gzipBytes;
    }
    if (meta.rawBytes !== undefined) {
        fields[CONTENT_RAW_BYTES_FIELD] = meta.rawBytes;
    }
    return fields;
}
export function unionYjsBytes(parts) {
    const merged = new Y.Doc();
    try {
        for (const part of parts) {
            if (part && part.byteLength > 0)
                Y.applyUpdate(merged, part);
        }
        return Y.encodeStateAsUpdate(merged);
    }
    finally {
        merged.destroy();
    }
}
export function appendUpdate(db, documentPath, payload) {
    return __awaiter(this, void 0, void 0, function* () {
        const col = collection(db, updatesCollectionPath(documentPath));
        return addDoc(col, Object.assign(Object.assign({ update: Bytes.fromUint8Array(payload.update), seq: payload.seq, epoch: payload.epoch }, (payload.clientId ? { clientId: payload.clientId } : {})), { createdAt: serverTimestamp() }));
    });
}
export function listUpdates(db_1, documentPath_1) {
    return __awaiter(this, arguments, void 0, function* (db, documentPath, epochField = DEFAULT_EPOCH_FIELD) {
        const shard = yield getDoc(doc(db, documentPath));
        const shardData = shard.exists()
            ? shard.data()
            : undefined;
        const currentEpoch = shardEpoch(shardData, epochField);
        const col = collection(db, updatesCollectionPath(documentPath));
        const snap = yield getDocs(col);
        const out = [];
        snap.forEach((d) => {
            const data = (typeof d.data === "function" ? d.data() : undefined);
            const update = readBytes(data === null || data === void 0 ? void 0 : data.update);
            if (!update)
                return;
            if (!updateEpochMatches(data === null || data === void 0 ? void 0 : data.epoch, currentEpoch))
                return;
            out.push({
                id: d.id,
                update,
                seq: typeof (data === null || data === void 0 ? void 0 : data.seq) === "number" ? data.seq : 0,
                clientId: typeof (data === null || data === void 0 ? void 0 : data.clientId) === "string" ? data.clientId : undefined,
            });
        });
        return out;
    });
}
function bytesEqual(a, b) {
    if (a.byteLength !== b.byteLength)
        return false;
    for (let i = 0; i < a.byteLength; i++) {
        if (a[i] !== b[i])
            return false;
    }
    return true;
}
function snapshotSvFromShardData(data) {
    return readBytes(data === null || data === void 0 ? void 0 : data[SNAPSHOT_SV_FIELD]);
}
function storagePathFromShardData(data) {
    const path = data === null || data === void 0 ? void 0 : data[CONTENT_STORAGE_PATH_FIELD];
    return typeof path === "string" && path.length > 0 ? path : undefined;
}
/**
 * Repair a missing Storage pointer after a successful `readDefault`.
 * Merge-only; no-ops when the shard already has a path or `content`.
 */
export function stampSnapshotMeta(opts) {
    return __awaiter(this, void 0, void 0, function* () {
        const ref = doc(opts.db, opts.documentPath);
        yield runTransaction(opts.db, (tx) => __awaiter(this, void 0, void 0, function* () {
            const snap = yield tx.get(ref);
            const data = snap.data();
            if (hasExistingSnapshot(data))
                return;
            tx.set(ref, Object.assign(Object.assign(Object.assign({}, snapshotStoreDocFields(opts.meta)), (opts.snapshotSV
                ? { [SNAPSHOT_SV_FIELD]: Bytes.fromUint8Array(opts.snapshotSV) }
                : {})), { updatedAt: serverTimestamp() }), { merge: true });
        }));
    });
}
export function writeSnapshot(opts) {
    return __awaiter(this, void 0, void 0, function* () {
        var _a, _b;
        var _c;
        const epochField = (_c = opts.epochField) !== null && _c !== void 0 ? _c : DEFAULT_EPOCH_FIELD;
        const ref = doc(opts.db, opts.documentPath);
        let outcome = "written";
        let stored;
        let existingSv;
        let existingPath;
        const useStore = snapshotGoesToStore(opts.snapshotStore, opts.content.byteLength);
        let content = opts.content;
        if (opts.snapshotStore && useStore) {
            // Peek first. Writing the store before this check clobbers an
            // Admin-packed blob when hasRemoteContent is still false (empty
            // first-write after a missing-path hydrate).
            let alreadyExists = false;
            let epoch = 0;
            yield runTransaction(opts.db, (tx) => __awaiter(this, void 0, void 0, function* () {
                const snap = yield tx.get(ref);
                const data = snap.data();
                assertExpectedShardEpoch(data, opts.expectedEpoch, epochField);
                alreadyExists = hasExistingSnapshot(data);
                epoch = shardEpoch(data, epochField);
                if (alreadyExists) {
                    existingSv = snapshotSvFromShardData(data);
                    existingPath = storagePathFromShardData(data);
                }
            }));
            if (alreadyExists) {
                return {
                    outcome: "exists",
                    snapshotSV: existingSv,
                    contentStoragePath: existingPath,
                };
            }
            if (opts.snapshotStore.storeFromBytes !== undefined) {
                // Hydrate does not probe for an object a closed tab uploaded without
                // committing the doc (DEV-1084), so union it here instead of
                // conflicting with it on every save.
                const orphan = yield (_b = (_a = opts.snapshotStore).readDefault) === null || _b === void 0 ? void 0 : _b.call(_a, { epoch });
                if (orphan)
                    content = unionYjsBytes([orphan.bytes, opts.content]);
            }
            stored = yield opts.snapshotStore.write(content);
        }
        yield runTransaction(opts.db, (tx) => __awaiter(this, void 0, void 0, function* () {
            const snap = yield tx.get(ref);
            const data = snap.data();
            assertExpectedShardEpoch(data, opts.expectedEpoch, epochField);
            if (hasExistingSnapshot(data)) {
                outcome = "exists";
                existingSv = snapshotSvFromShardData(data);
                existingPath = storagePathFromShardData(data);
                return;
            }
            if (stored) {
                tx.set(ref, Object.assign(Object.assign({}, snapshotStoreDocFields(stored)), { [SNAPSHOT_SV_FIELD]: Bytes.fromUint8Array(Y.encodeStateVectorFromUpdate(content)), updatedAt: serverTimestamp() }), { merge: true });
                return;
            }
            tx.set(ref, Object.assign(Object.assign({}, opts.documentMapper(Bytes.fromUint8Array(opts.content))), { [SNAPSHOT_SV_FIELD]: Bytes.fromUint8Array(Y.encodeStateVectorFromUpdate(opts.content)), updatedAt: serverTimestamp() }), { merge: true });
        }));
        return { outcome, snapshotSV: existingSv, contentStoragePath: existingPath };
    });
}
export function foldUpdates(opts) {
    return __awaiter(this, void 0, void 0, function* () {
        var _a;
        const epochField = (_a = opts.epochField) !== null && _a !== void 0 ? _a : DEFAULT_EPOCH_FIELD;
        if (opts.listed.length === 0 && !opts.force)
            return { status: "empty" };
        const ref = doc(opts.db, opts.documentPath);
        const store = opts.snapshotStore;
        if (store && store.storeFromBytes === undefined) {
            return foldUpdatesWithStore(opts, ref, store, epochField);
        }
        let result = { status: "empty" };
        let toStore = false;
        yield runTransaction(opts.db, (tx) => __awaiter(this, void 0, void 0, function* () {
            const snap = yield tx.get(ref);
            const data = snap.data();
            assertExpectedShardEpoch(data, opts.expectedEpoch, epochField);
            // A transaction can rerun: decide again from what it read this time.
            toStore = !!store && !!storagePathFromShardData(data);
            if (toStore)
                return;
            const remote = readBytes(data === null || data === void 0 ? void 0 : data.content);
            const snapshot = unionYjsBytes([
                remote,
                ...opts.listed.map((u) => u.update),
                opts.localUpdate,
            ]);
            if (snapshotGoesToStore(store, snapshot.byteLength)) {
                toStore = true;
                return;
            }
            const sizeKind = contentSizeKind(snapshot.byteLength, opts.maxContentBytes);
            // Nearing the cap is not a problem when the store takes over before it.
            const kind = sizeKind === "warn" && storeLiftsContentCap(store, opts.maxContentBytes)
                ? "ok"
                : sizeKind;
            if (kind === "abort") {
                result = { status: "abort", byteLength: snapshot.byteLength };
                return;
            }
            tx.set(ref, Object.assign(Object.assign({}, opts.documentMapper(Bytes.fromUint8Array(snapshot))), { [SNAPSHOT_SV_FIELD]: Bytes.fromUint8Array(Y.encodeStateVectorFromUpdate(snapshot)), updatedAt: serverTimestamp() }), { merge: true });
            for (const update of opts.listed) {
                tx.delete(doc(opts.db, `${updatesCollectionPath(opts.documentPath)}/${update.id}`));
            }
            result = {
                status: "ok",
                snapshot,
                byteLength: snapshot.byteLength,
                kind,
            };
        }));
        if (store && toStore) {
            return foldUpdatesWithStore(opts, ref, store, epochField);
        }
        return result;
    });
}
function foldUpdatesWithStore(opts, ref, snapshotStore, epochField) {
    return __awaiter(this, void 0, void 0, function* () {
        var _a;
        let remoteMeta = readSnapshotMeta(undefined);
        yield runTransaction(opts.db, (tx) => __awaiter(this, void 0, void 0, function* () {
            const snap = yield tx.get(ref);
            const data = snap.data();
            assertExpectedShardEpoch(data, opts.expectedEpoch, epochField);
            remoteMeta = readSnapshotMeta(data);
        }));
        let remote;
        const storedMeta = snapshotMetaFromFields(remoteMeta);
        const mergeInline = snapshotStore.inlineContent === "merge";
        if (storedMeta) {
            remote = yield snapshotStore.read(storedMeta);
        }
        else if (mergeInline && snapshotStore.readDefault) {
            // First move off inline `content`: union an object another writer left at
            // the target without committing a pointer, instead of failing on it.
            remote = (_a = (yield snapshotStore.readDefault({ epoch: remoteMeta.epoch }))) === null || _a === void 0 ? void 0 : _a.bytes;
        }
        // Inline `content` is a legacy snapshot (the shard predates its store) or
        // one a replica without the store folded beside it (DEV-353). Merge it.
        const inline = mergeInline ? remoteMeta.content : undefined;
        const snapshot = unionYjsBytes([
            remote,
            inline,
            ...opts.listed.map((u) => u.update),
            opts.localUpdate,
        ]);
        const written = yield snapshotStore.write(snapshot);
        let result = { status: "empty" };
        yield runTransaction(opts.db, (tx) => __awaiter(this, void 0, void 0, function* () {
            const snap = yield tx.get(ref);
            const data = snap.data();
            assertExpectedShardEpoch(data, opts.expectedEpoch, epochField);
            if (mergeInline) {
                // Two first folds (this client and the server, or two tabs) can write
                // different objects; the later commit must not drop updates the other
                // folded and deleted. Retry from the new pointer instead.
                const now = readSnapshotMeta(data, epochField);
                if (now.contentStoragePath !== remoteMeta.contentStoragePath ||
                    now.contentStorageGeneration !== remoteMeta.contentStorageGeneration) {
                    throw new SnapshotPointerChangedError(opts.documentPath);
                }
            }
            // Drop inline bytes only when they are the ones merged above; a
            // concurrent inline fold stays for the next reader to union.
            const current = readBytes(data === null || data === void 0 ? void 0 : data.content);
            const dropInline = !!current && !!inline && bytesEqual(current, inline);
            tx.set(ref, Object.assign(Object.assign(Object.assign(Object.assign({}, snapshotStoreDocFields(written)), { [SNAPSHOT_SV_FIELD]: Bytes.fromUint8Array(Y.encodeStateVectorFromUpdate(snapshot)) }), (dropInline ? { content: deleteField() } : {})), { updatedAt: serverTimestamp() }), { merge: true });
            for (const update of opts.listed) {
                tx.delete(doc(opts.db, `${updatesCollectionPath(opts.documentPath)}/${update.id}`));
            }
            result = {
                status: "ok",
                snapshot,
                byteLength: snapshot.byteLength,
                kind: "ok",
            };
        }));
        return result;
    });
}
