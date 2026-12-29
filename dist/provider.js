var __awaiter = (this && this.__awaiter) || function (thisArg, _arguments, P, generator) {
    function adopt(value) { return value instanceof P ? value : new P(function (resolve) { resolve(value); }); }
    return new (P || (P = Promise))(function (resolve, reject) {
        function fulfilled(value) { try { step(generator.next(value)); } catch (e) { reject(e); } }
        function rejected(value) { try { step(generator["throw"](value)); } catch (e) { reject(e); } }
        function step(result) { result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected); }
        step((generator = generator.apply(thisArg, _arguments || [])).next());
    });
};
import { getFirestore, onSnapshot, doc, collection, getDocFromServer, runTransaction, } from "@firebase/firestore";
import * as Y from "yjs";
import { ObservableV2 } from "lib0/observable";
import * as awarenessProtocol from "y-protocols/awareness";
import { deleteInstance, initiateInstance, refreshPeers } from "./utils";
import { WebRtc } from "./webrtc";
import { createGraph } from "./graph";
import { createPersistenceAdapter, decodeEpochMeta, encodeEpochMeta, persistenceMetaKey, } from "./persistence";
import { EMPTY_YJS_UPDATE_MAX_BYTES, FIRESTORE_CONTENT_MAX_BYTES, contentSizeKind, } from "./firestore-limits";
import { appendUpdate, DEFAULT_EPOCH_FIELD, DEFAULT_FOLD_BYTES_FRACTION, DEFAULT_FOLD_UPDATE_THRESHOLD, EpochMismatchError, foldUpdates, isAlreadyExistsError, listUpdates, readBytes, readSnapshotMeta, snapshotMetaFromFields, updateEpochMatches, updateIdFromAlreadyExistsError, updatesCollectionPath, writeSnapshot, stampSnapshotMeta, storeLiftsContentCap, unionYjsBytes, } from "./append-store";
import { enqueueTabFold } from "./fold-scheduler";
import { mergeStateVectors, stateVectorCovers, stateVectorFromUpdate } from "./state-vector";
import { addDeleteRanges, encodeDeltaWithDeleteRanges, subtractDeleteRanges, } from "./delete-set";
/** Transaction origin for content read from Firestore (or already persisted). */
const FIREBASE_UPDATE_ORIGIN = "origin:firebase/update";
/** Default budget for `appendUpdate` / first-snapshot Firestore writes. */
export const DEFAULT_SAVE_TIMEOUT_MS = 15000;
const SNAPSHOT_BACKOFF_BASE_MS = 500;
const SNAPSHOT_BACKOFF_MAX_MS = 16000;
const FOLD_BACKOFF_MS = 30000;
/** Trailing debounce for full-doc IndexedDB encodes after local updates. */
export const LOCAL_PERSIST_DEBOUNCE_MS = 500;
/**
 * Delay before caching remote (Firestore / peer) updates in IndexedDB. The
 * server already holds them, so the local copy only warms the next open;
 * each save is a full-doc encode on the main thread, which on a multi-MB
 * shard costs hundreds of ms per remote update (DEV-358). A local edit or a
 * hide / kill flush still saves them sooner.
 */
export const REMOTE_LOCAL_PERSIST_DELAY_MS = 10000;
/**
 * FireProvider class that handles firestore data sync and awareness
 * based on webRTC.
 * @param firebaseApp Firestore instance
 * @param ydoc ydoc
 * @param path path to the firestore document (ex. collection/documentuid)
 * @param maxUpdatesThreshold maximum number of updates to wait for before sending updates to peers
 * @param maxWaitTime maximum miliseconds to wait before sending updates to peers
 * @param maxWaitFirestoreTime miliseconds to wait before syncing this client's update to firestore
 * @param maxFirestoreDeferral maximum miliseconds local re-entry can postpone a Firestore flush
 */
export class FireProvider extends ObservableV2 {
    get clientTimeOffset() {
        return this.timeOffset;
    }
    enterEpochReplace(to) {
        var _a;
        if (this.epochReplaced)
            return;
        const from = (_a = this.hydratedEpoch) !== null && _a !== void 0 ? _a : 0;
        this.epochReplaced = true;
        void this.deleteLocal();
        if (this.onEpochReplace)
            this.onEpochReplace({ from, to });
    }
    /**
     * Server epoch when it is strictly newer than this replica's hydrate.
     * `null` means the epoch did not advance, or the server read failed —
     * the caller must rethrow the original append error.
     */
    epochAdvancedOnServer() {
        return __awaiter(this, void 0, void 0, function* () {
            try {
                const snap = yield getDocFromServer(doc(this.db, this.documentPath));
                const epoch = snap.exists()
                    ? readSnapshotMeta(snap.data(), this.epochField).epoch
                    : 0;
                if (this.hydratedEpoch === undefined || epoch <= this.hydratedEpoch) {
                    return null;
                }
                return epoch;
            }
            catch (_a) {
                return null;
            }
        });
    }
    /**
     * Refuse Firestore content/update writes until a server snapshot has
     * pinned an epoch, and stop once this replica has been replaced.
     * A newer epoch observed by the doc listener takes the replace path
     * before any write.
     */
    assertCanWriteFirestore() {
        if (this.epochReplaced)
            throw new FirestoreWriteStopped();
        if (this.hydratedEpoch === undefined)
            throw new FirestoreWriteDeferred();
        if (this.latestObservedEpoch !== undefined &&
            this.latestObservedEpoch > this.hydratedEpoch) {
            this.enterEpochReplace(this.latestObservedEpoch);
            throw new FirestoreWriteStopped();
        }
    }
    saveContext(byteLength, reason, extra) {
        return {
            documentPath: this.documentPath,
            byteLength,
            code: extra === null || extra === void 0 ? void 0 : extra.code,
            fromCache: this.lastSnapshotFromCache,
            ready: this.ready,
            serverReady: this.serverReady,
            reason,
        };
    }
    /**
     * Race a Firestore write against {@link saveTimeoutMs}. On timeout the
     * underlying promise is left running (Firestore cannot cancel `addDoc`);
     * a dangling `.then` swallows the late result so `lastPersistedSV` /
     * `lastSeq` stay with the caller that already threw.
     */
    awaitWithSaveTimeout(work) {
        this.savePhase = "write";
        this.saveWriteStartedAt = Date.now();
        return new Promise((resolve, reject) => {
            let settled = false;
            const timer = setTimeout(() => {
                if (settled)
                    return;
                settled = true;
                void work.then(() => undefined, () => undefined);
                reject(Object.assign(new Error("y-fire: Firestore save timed out"), {
                    reason: "save-timeout",
                }));
            }, this.saveTimeoutMs);
            work.then((value) => {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timer);
                resolve(value);
            }, (error) => {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timer);
                reject(error);
            });
        });
    }
    ;
    kill() {
        const _super = Object.create(null, {
            destroy: { get: () => super.destroy }
        });
        return __awaiter(this, arguments, void 0, function* (keepReadOnly = false) {
            try {
                yield this.flushSaveToLocal();
            }
            catch (error) {
                this.consoleHandler("kill: local persist error", error);
            }
            if (this.serverReady && (this.firestoreTimeout || this.cache)) {
                try {
                    yield this.saveToFirestore();
                }
                catch (error) {
                    this.consoleHandler("kill: flush error", error);
                }
            }
            this.instanceConnection.destroy();
            removeEventListener("beforeunload", this.destroy);
            removeEventListener("pagehide", this.destroy);
            removeEventListener("visibilitychange", this.onVisibilityChange);
            removeEventListener("pageshow", this.onPageShow);
            if (this.recreateTimeout)
                clearTimeout(this.recreateTimeout);
            if (this.cacheTimeout)
                clearTimeout(this.cacheTimeout);
            if (this.firestoreTimeout)
                clearTimeout(this.firestoreTimeout);
            if (this.snapshotRetryTimeout)
                clearTimeout(this.snapshotRetryTimeout);
            if (this.meshRetryTimeout)
                clearTimeout(this.meshRetryTimeout);
            if (this.saveRetryTimeout)
                clearTimeout(this.saveRetryTimeout);
            if (this.localPersistTimeout)
                clearTimeout(this.localPersistTimeout);
            this.doc.off("update", this.updateHandler);
            this.doc.off("afterTransaction", this.trackDeletes);
            this.awareness.off("update", this.awarenessUpdateHandler);
            deleteInstance(this.db, this.documentPath, this.uid);
            if (this.unsubscribeData && !keepReadOnly) {
                this.unsubscribeData();
                delete this.unsubscribeData;
            }
            if (this.unsubscribeMesh) {
                this.unsubscribeMesh();
                delete this.unsubscribeMesh;
            }
            if (this.peersRTC) {
                if (this.peersRTC.receivers) {
                    Object.values(this.peersRTC.receivers).forEach((receiver) => receiver.destroy());
                }
                if (this.peersRTC.senders) {
                    Object.values(this.peersRTC.senders).forEach((sender) => sender.destroy());
                }
            }
            this.ready = false;
            this.serverReady = false;
            _super.destroy.call(this);
        });
    }
    constructor({ firebaseApp, ydoc, path, docMapper, maxUpdatesThreshold, maxWaitTime, maxWaitFirestoreTime, maxFirestoreDeferral, persistence, maxContentBytes, foldUpdateThreshold, foldBytesFraction, epochField, saveTimeoutMs, snapshotStore, onMainThreadWork, }) {
        super();
        this.timeOffset = 0; // offset to server time in mili seconds
        this.clients = [];
        this.peersReceivers = new Set([]);
        this.peersSenders = new Set([]);
        this.peersRTC = {
            receivers: {},
            senders: {},
        };
        this.documentMapper = (bytes) => ({ content: bytes });
        this.maxCacheUpdates = 20;
        this.cacheUpdateCount = 0;
        this.maxRTCWait = 100;
        this.maxFirestoreWait = 3000;
        this.maxFirestoreDeferral = 10000;
        this.maxContentBytes = FIRESTORE_CONTENT_MAX_BYTES;
        this.saveTimeoutMs = DEFAULT_SAVE_TIMEOUT_MS;
        this.saveInFlight = false;
        this.lastLocalFlushMs = null;
        this.lastEncodeMs = null;
        this.lastLocalEncodeMs = null;
        this.lastSaveDurationMs = null;
        this.saveQueued = false;
        this.firebaseDataLastUpdatedAt = new Date().getTime();
        this.instanceConnection = new ObservableV2();
        this.snapshotRetryAttempt = 0;
        // Separate from `snapshotRetryAttempt`: every retry re-subscribes and the
        // listeners' (often cached) first snapshot resets that counter before the
        // snapshotStore read can fail again, which pinned a persistent Storage
        // error (e.g. storage/unauthorized) at the base delay forever.
        this.hydrateRetryAttempt = 0;
        this.meshRetryAttempt = 0;
        /** Doc content not yet written to IndexedDB. */
        this.localSaveDirty = false;
        /** A local edit (not a remote update) is among the unsaved content. */
        this.localEditUnsaved = false;
        this.dataListenerPaused = false;
        this.pendingSyncLocal = false;
        /**
         * Deletions made outside a Firestore apply (local edits, peers, IndexedDB)
         * that no successful write has carried yet. Appends ship these instead of
         * the doc's whole delete set (DEV-356).
         */
        this.unpersistedDeletes = new Map();
        this.lastSnapshotFromCache = true;
        this.hasRemoteContent = false;
        this.epochReplaced = false;
        this.appliedUpdateIds = new Set();
        this.lastSeq = 0;
        this.docServerSnapshot = false;
        this.updatesServerSnapshot = false;
        this.foldUpdateThreshold = DEFAULT_FOLD_UPDATE_THRESHOLD;
        this.foldBytesFraction = DEFAULT_FOLD_BYTES_FRACTION;
        this.epochField = DEFAULT_EPOCH_FIELD;
        this.updateDocCount = 0;
        this.updateTotalBytes = 0;
        this.listedUpdates = [];
        this.foldInFlight = false;
        this.foldQueued = false;
        this.foldAbortReported = false;
        this.updatesAccessDenied = false;
        this.updatesDeniedWarned = false;
        /** The shard doc last seen names a Storage snapshot. */
        this.snapshotInStore = false;
        this.snapshotHydrateGen = 0;
        this.ready = false;
        this.serverReady = false;
        this.init = () => __awaiter(this, void 0, void 0, function* () {
            this.trackData(); // initiate this before creating instance, so that users with read permissions can also view the document
            // Attach update handler immediately so writes (and onSaving) work even when
            // initiateInstance() fails or hangs offline. this.uid stays from previous session until we get a new one.
            this.initiateHandler();
            try {
                const data = yield initiateInstance(this.db, this.documentPath);
                this.instanceConnection.on("closed", this.trackConnections);
                this.uid = data.uid;
                this.timeOffset = data.offset;
                addEventListener("beforeunload", this.destroy);
                addEventListener("pagehide", this.destroy);
                addEventListener("visibilitychange", this.onVisibilityChange);
                addEventListener("pageshow", this.onPageShow);
            }
            catch (error) {
                this.consoleHandler("Could not connect to a peer network.");
                // this.uid stays from previous session; update handler already attached above
            }
        });
        this.syncLocal = () => __awaiter(this, void 0, void 0, function* () {
            var _a;
            if (!this.serverReady || this.hydratedEpoch === undefined) {
                this.pendingSyncLocal = true;
                return;
            }
            if (this.epochReplaced) {
                this.pendingSyncLocal = false;
                return;
            }
            this.pendingSyncLocal = false;
            try {
                const local = yield this.persistenceAdapter.getLocal(this.documentPath);
                const metaBytes = yield this.persistenceAdapter.getLocal(persistenceMetaKey(this.documentPath));
                const localEpoch = decodeEpochMeta(metaBytes);
                if (local && ((_a = this.hydratedEpoch) !== null && _a !== void 0 ? _a : 0) > localEpoch) {
                    yield this.deleteLocal();
                    return;
                }
                if (local) {
                    Y.applyUpdate(this.doc, local, { key: "local-sync" });
                    if (this.persistenceMode !== "none") {
                        this.sendToFirestoreQueue();
                    }
                }
            }
            catch (e) {
                this.consoleHandler("get local error", e);
            }
        });
        this.saveToLocal = () => __awaiter(this, void 0, void 0, function* () {
            var _a;
            const hadLocalEdit = this.localEditUnsaved;
            this.localSaveDirty = false;
            this.localEditUnsaved = false;
            try {
                const startedAt = Date.now();
                const currentDoc = Y.encodeStateAsUpdate(this.doc);
                this.lastLocalEncodeMs = Date.now() - startedAt;
                this.reportWork("local-encode", this.lastLocalEncodeMs, currentDoc);
                yield this.persistenceAdapter.setLocal(this.documentPath, currentDoc);
                yield this.persistenceAdapter.setLocal(persistenceMetaKey(this.documentPath), encodeEpochMeta((_a = this.hydratedEpoch) !== null && _a !== void 0 ? _a : 0));
            }
            catch (e) {
                this.localSaveDirty = true;
                this.localEditUnsaved = this.localEditUnsaved || hadLocalEdit;
                this.consoleHandler("set local error", e);
            }
        });
        this.clearLocalPersistTimer = () => {
            if (this.localPersistTimeout)
                clearTimeout(this.localPersistTimeout);
            this.localPersistTimeout = undefined;
            this.localPersistDueAt = undefined;
        };
        /**
         * Local edits keep the trailing {@link LOCAL_PERSIST_DEBOUNCE_MS}
         * debounce. Remote updates wait {@link REMOTE_LOCAL_PERSIST_DELAY_MS} and
         * never push back a save that is already due sooner.
         */
        this.scheduleSaveToLocal = (remote = false) => {
            if (this.persistenceMode === "none")
                return;
            this.localSaveDirty = true;
            if (!remote)
                this.localEditUnsaved = true;
            const dueAt = Date.now() +
                (remote ? REMOTE_LOCAL_PERSIST_DELAY_MS : LOCAL_PERSIST_DEBOUNCE_MS);
            if (remote &&
                this.localPersistTimeout &&
                this.localPersistDueAt !== undefined &&
                this.localPersistDueAt <= dueAt) {
                return;
            }
            this.clearLocalPersistTimer();
            this.localPersistDueAt = dueAt;
            this.localPersistTimeout = setTimeout(() => {
                this.localPersistTimeout = undefined;
                this.localPersistDueAt = undefined;
                void this.saveToLocal();
            }, dueAt - Date.now());
        };
        /**
         * Write unsaved content to IndexedDB now. A no-op when nothing changed
         * since the last local save: every Firestore save flushes first, and a
         * second full-doc encode of an unchanged doc is pure main-thread cost
         * (DEV-358). `localEditsOnly` skips content that is only remote updates.
         */
        this.flushSaveToLocal = (...args_1) => __awaiter(this, [...args_1], void 0, function* (options = {}) {
            if (this.persistenceMode === "none") {
                this.clearLocalPersistTimer();
                return;
            }
            if (!this.localSaveDirty)
                return;
            if (options.localEditsOnly && !this.localEditUnsaved)
                return;
            this.clearLocalPersistTimer();
            yield this.saveToLocal();
        });
        this.deleteLocal = () => __awaiter(this, void 0, void 0, function* () {
            try {
                yield this.persistenceAdapter.deleteLocal(this.documentPath);
                yield this.persistenceAdapter.deleteLocal(persistenceMetaKey(this.documentPath));
            }
            catch (e) {
                this.consoleHandler("del local error", e);
            }
        });
        this.initiateHandler = () => {
            this.consoleHandler("FireProvider initiated!");
            this.awareness.on("update", this.awarenessUpdateHandler);
            // We will track the mesh document on Firestore to
            // keep track of selected peers
            this.trackMesh();
            this.doc.on("update", this.updateHandler);
            this.pendingSyncLocal = this.persistenceMode !== "none";
        };
        this.scheduleSnapshotRetry = () => {
            const delay = Math.min(SNAPSHOT_BACKOFF_BASE_MS * Math.pow(2, this.snapshotRetryAttempt), SNAPSHOT_BACKOFF_MAX_MS);
            this.snapshotRetryAttempt++;
            this.consoleHandler("Scheduling trackData retry", `attempt ${this.snapshotRetryAttempt}, delay ${delay}ms`);
            if (this.snapshotRetryTimeout)
                clearTimeout(this.snapshotRetryTimeout);
            this.snapshotRetryTimeout = setTimeout(() => {
                this.trackData();
            }, delay);
        };
        this.scheduleHydrateRetry = () => {
            const delay = Math.min(SNAPSHOT_BACKOFF_BASE_MS * Math.pow(2, this.hydrateRetryAttempt), SNAPSHOT_BACKOFF_MAX_MS);
            this.hydrateRetryAttempt++;
            this.consoleHandler("Scheduling snapshot hydrate retry", `attempt ${this.hydrateRetryAttempt}, delay ${delay}ms`);
            if (this.snapshotRetryTimeout)
                clearTimeout(this.snapshotRetryTimeout);
            this.snapshotRetryTimeout = setTimeout(() => {
                this.trackData();
            }, delay);
        };
        this.scheduleMeshRetry = () => {
            const delay = Math.min(SNAPSHOT_BACKOFF_BASE_MS * Math.pow(2, this.meshRetryAttempt), SNAPSHOT_BACKOFF_MAX_MS);
            this.meshRetryAttempt++;
            this.consoleHandler("Scheduling trackMesh retry", `attempt ${this.meshRetryAttempt}, delay ${delay}ms`);
            if (this.meshRetryTimeout)
                clearTimeout(this.meshRetryTimeout);
            this.meshRetryTimeout = setTimeout(() => {
                this.trackMesh();
            }, delay);
        };
        this.maybeBecomeServerReady = () => {
            if (this.serverReady)
                return;
            if (!this.docServerSnapshot)
                return;
            if (!this.updatesServerSnapshot && !this.updatesAccessDenied)
                return;
            this.serverReady = true;
            if (this.onServerReady)
                this.onServerReady();
            void this.syncLocal();
        };
        this.reportWork = (phase, ms, bytes) => {
            if (!this.onMainThreadWork)
                return;
            try {
                this.onMainThreadWork({
                    documentPath: this.documentPath,
                    phase,
                    ms,
                    bytes: bytes.byteLength,
                });
            }
            catch (e) {
                this.consoleHandler("onMainThreadWork error", e);
            }
        };
        this.applyRemoteUpdateBytes = (bytes, updateId) => {
            this.firebaseDataLastUpdatedAt = new Date().getTime();
            const applyStartedAt = Date.now();
            const integrated = this.applyFirestoreBytes(bytes, "update", updateId);
            this.reportWork("remote-apply", Date.now() - applyStartedAt, bytes);
            if (!integrated)
                return;
            this.lastPersistedSV = mergeStateVectors(this.lastPersistedSV, stateVectorFromUpdate(bytes));
        };
        /**
         * Apply Firestore bytes. A throw is either a host observer failing after
         * Yjs integrated the bytes, or bytes Yjs cannot decode. Neither is a
         * Firestore failure, so report it and return whether the doc now holds
         * the bytes instead of rethrowing into the listener (DEV-455).
         */
        this.applyFirestoreBytes = (bytes, source, updateId) => {
            try {
                Y.applyUpdate(this.doc, bytes, FIREBASE_UPDATE_ORIGIN);
                return true;
            }
            catch (error) {
                let integrated = false;
                try {
                    integrated = stateVectorCovers(Y.encodeStateVector(this.doc), stateVectorFromUpdate(bytes));
                }
                catch (_a) {
                    // Undecodable bytes: not integrated.
                }
                this.reportRemoteApplyError(Object.assign(Object.assign({ documentPath: this.documentPath, source }, (updateId !== undefined ? { updateId } : {})), { integrated,
                    error }));
                return integrated;
            }
        };
        /**
         * Snapshot bytes that did not apply leave the replica without its base:
         * throw so the doc listener retries with backoff. An observer error after
         * the bytes integrated is only reported.
         */
        this.applySnapshotBytes = (bytes) => {
            if (!this.applyFirestoreBytes(bytes, "snapshot")) {
                throw new Error("y-fire: snapshot bytes did not apply");
            }
        };
        this.reportRemoteApplyError = (event) => {
            if (!this.onRemoteApplyError) {
                this.consoleHandler("Remote apply error", event.error);
                return;
            }
            try {
                this.onRemoteApplyError(event);
            }
            catch (e) {
                this.consoleHandler("onRemoteApplyError error", e);
            }
        };
        this.replayObservedUpdates = () => {
            if (this.lastUpdatesSnapshot) {
                this.consumeUpdatesSnapshot(this.lastUpdatesSnapshot);
            }
        };
        this.consumeUpdatesSnapshot = (snap) => {
            this.updateDocCount = 0;
            this.updateTotalBytes = 0;
            const listed = [];
            const currentEpoch = this.hydratedEpoch;
            if (!this.epochReplaced &&
                currentEpoch !== undefined &&
                typeof snap.forEach === "function") {
                snap.forEach((d) => {
                    const data = (typeof d.data === "function" ? d.data() : undefined);
                    const bytes = readBytes(data === null || data === void 0 ? void 0 : data.update);
                    if (!bytes)
                        return;
                    if (!updateEpochMatches(data === null || data === void 0 ? void 0 : data.epoch, currentEpoch))
                        return;
                    listed.push({
                        id: d.id,
                        update: bytes,
                        seq: typeof (data === null || data === void 0 ? void 0 : data.seq) === "number" ? data.seq : 0,
                        clientId: typeof (data === null || data === void 0 ? void 0 : data.clientId) === "string" ? data.clientId : undefined,
                    });
                    this.updateDocCount++;
                    this.updateTotalBytes += bytes.byteLength;
                    if (this.appliedUpdateIds.has(d.id))
                        return;
                    this.appliedUpdateIds.add(d.id);
                    if (typeof (data === null || data === void 0 ? void 0 : data.seq) === "number" && data.seq > this.lastSeq) {
                        this.lastSeq = data.seq;
                    }
                    this.applyRemoteUpdateBytes(bytes, d.id);
                });
            }
            this.listedUpdates = listed;
        };
        this.trackData = () => {
            // Whenever there are changes to the firebase document
            // pull the changes and merge them to the current
            // yjs document
            if (this.unsubscribeData)
                this.unsubscribeData();
            if (this.snapshotRetryTimeout) {
                clearTimeout(this.snapshotRetryTimeout);
                delete this.snapshotRetryTimeout;
            }
            this.dataListenerPaused = false;
            const unsubDoc = onSnapshot(doc(this.db, this.documentPath), { includeMetadataChanges: true }, (snap) => {
                // Reset the backoff only once a snapshot was handled: a snapshot
                // that keeps failing must back off, not retry every 500 ms (DEV-455).
                void this.handleDocSnapshot(snap).then(() => {
                    this.snapshotRetryAttempt = 0;
                }, (error) => {
                    this.consoleHandler("Firestore sync error", error);
                    this.scheduleSnapshotRetry();
                });
            }, (error) => {
                this.consoleHandler("Firestore sync error", error);
                if (error.code === "permission-denied") {
                    if (this.onDeleted)
                        this.onDeleted();
                    return;
                }
                this.scheduleSnapshotRetry();
            });
            const unsubUpdates = onSnapshot(collection(this.db, updatesCollectionPath(this.documentPath)), { includeMetadataChanges: true }, (snap) => {
                var _a;
                const fromCache = ((_a = snap.metadata) === null || _a === void 0 ? void 0 : _a.fromCache) === true;
                this.updatesAccessDenied = false;
                this.lastUpdatesSnapshot = snap;
                this.consumeUpdatesSnapshot(snap);
                // Before hydrate, consuming is a no-op: it proves nothing about a
                // doc snapshot that keeps failing, so it must not reset its backoff.
                if (this.hydratedEpoch !== undefined)
                    this.snapshotRetryAttempt = 0;
                if (!fromCache) {
                    this.updatesServerSnapshot = true;
                    this.maybeBecomeServerReady();
                }
            }, (error) => {
                this.consoleHandler("Firestore updates sync error", error);
                if (error.code === "permission-denied") {
                    this.updatesAccessDenied = true;
                    if (!this.updatesDeniedWarned) {
                        this.updatesDeniedWarned = true;
                        this.consoleHandler("Updates collection permission-denied; writing full snapshots until access is restored");
                    }
                    this.maybeBecomeServerReady();
                    return;
                }
                this.scheduleSnapshotRetry();
            });
            this.unsubscribeData = () => {
                this.snapshotHydrateGen++;
                unsubDoc();
                unsubUpdates();
            };
        };
        /**
         * Read the shard doc from the server, bypassing the persistent cache and
         * the listen target. `getDocFromServer` listens on the same target as
         * {@link trackData}, so a stale "missing" entry answers it too; a
         * transaction read goes to the backend directly. The read is kept when
         * only the commit fails (it verifies the read doc, which a read-only
         * user may be refused). `null` when nothing was read.
         */
        this.readShardDocFromServer = () => __awaiter(this, void 0, void 0, function* () {
            let read;
            try {
                yield runTransaction(this.db, (tx) => __awaiter(this, void 0, void 0, function* () {
                    const snap = yield tx.get(doc(this.db, this.documentPath));
                    read = snap.exists()
                        ? {
                            exists: true,
                            data: snap.data(),
                        }
                        : { exists: false };
                }));
            }
            catch (error) {
                this.consoleHandler("Firestore server read error", error);
            }
            return read !== null && read !== void 0 ? read : null;
        });
        this.reportSnapshotAnomaly = (kind) => {
            this.consoleHandler("Snapshot anomaly", kind);
            if (!this.onSnapshotAnomaly)
                return;
            try {
                this.onSnapshotAnomaly({ documentPath: this.documentPath, kind });
            }
            catch (e) {
                this.consoleHandler("onSnapshotAnomaly error", e);
            }
        };
        this.handleDocSnapshot = (snap) => __awaiter(this, void 0, void 0, function* () {
            var _a;
            const hydrateGen = ++this.snapshotHydrateGen;
            const fromCache = ((_a = snap.metadata) === null || _a === void 0 ? void 0 : _a.fromCache) === true;
            this.lastSnapshotFromCache = fromCache;
            if (snap.exists()) {
                const data = snap.data();
                const meta = readSnapshotMeta(data, this.epochField);
                this.latestObservedEpoch = meta.epoch;
                if (this.hydratedEpoch !== undefined &&
                    meta.epoch > this.hydratedEpoch) {
                    this.enterEpochReplace(meta.epoch);
                }
                else {
                    const applied = yield this.applyRemoteSnapshot(meta, hydrateGen);
                    if (!applied)
                        return;
                    this.hydrateRetryAttempt = 0;
                    this.hydratedEpoch = meta.epoch;
                    this.replayObservedUpdates();
                }
                if (hydrateGen !== this.snapshotHydrateGen)
                    return;
                if (!this.ready) {
                    if (this.onReady) {
                        this.onReady();
                        this.ready = true;
                    }
                }
            }
            else if (!fromCache &&
                !this.epochReplaced &&
                this.hydratedEpoch === undefined) {
                // "Missing" from the server. Cache-only "missing" must not pin epoch 0
                // or a later server snapshot of a real epoch false-triggers replace.
                // A stale cache entry can still report a live doc as missing here
                // (DEV-421), so confirm with a read that bypasses the listen target.
                const confirmed = yield this.readShardDocFromServer();
                if (hydrateGen !== this.snapshotHydrateGen)
                    return;
                if (!confirmed) {
                    this.reportSnapshotAnomaly("missing-verify-failed");
                    this.scheduleHydrateRetry();
                    return;
                }
                if (confirmed.exists) {
                    this.reportSnapshotAnomaly("listener-missing-doc-exists");
                    const meta = readSnapshotMeta(confirmed.data, this.epochField);
                    this.latestObservedEpoch = meta.epoch;
                    const applied = yield this.applyRemoteSnapshot(meta, hydrateGen);
                    if (!applied)
                        return;
                    this.hydrateRetryAttempt = 0;
                    this.hydratedEpoch = meta.epoch;
                    this.replayObservedUpdates();
                    if (hydrateGen !== this.snapshotHydrateGen)
                        return;
                    if (!this.ready && this.onReady) {
                        this.onReady();
                        this.ready = true;
                    }
                }
                else {
                    // The store can hold an object no shard doc points to: a first write
                    // uploads the object, then commits the doc, and a tab closed in
                    // between leaves only the object (DEV-1084). Look for it here, or
                    // every later first write conflicts with it and never saves.
                    if (this.snapshotStore) {
                        const applied = yield this.applyRemoteSnapshot(readSnapshotMeta(undefined, this.epochField), hydrateGen);
                        if (!applied)
                            return;
                        this.hydrateRetryAttempt = 0;
                    }
                    this.latestObservedEpoch = 0;
                    this.hydratedEpoch = 0;
                    this.replayObservedUpdates();
                }
            }
            if (hydrateGen !== this.snapshotHydrateGen)
                return;
            if (!fromCache) {
                this.docServerSnapshot = true;
                this.maybeBecomeServerReady();
            }
        });
        /**
         * Apply remote snapshot bytes. Returns false when a storage read failed
         * (retry scheduled) or a newer snapshot superseded this one.
         */
        this.applyRemoteSnapshot = (meta, hydrateGen) => __awaiter(this, void 0, void 0, function* () {
            var _a;
            if (this.snapshotStore) {
                let stored = snapshotMetaFromFields(meta);
                this.snapshotInStore = !!stored;
                let defaultBytes;
                // A shard can predate its store (DEV-353: `handle-registry` moved off
                // inline `content`). With no Storage pointer that inline snapshot is
                // still authoritative, so skip the conventional-object probe. Stores
                // that never had inline content ignore the field, as before.
                const inlineMeta = this.snapshotStore.inlineContent === "merge"
                    ? meta
                    : Object.assign(Object.assign({}, meta), { content: undefined });
                // An overflow store (DEV-820) never probes: most of its shards are small
                // and inline, and a missing object would cost every new one a request.
                if (!stored &&
                    !inlineMeta.content &&
                    this.snapshotStore.storeFromBytes === undefined &&
                    this.snapshotStore.readDefault) {
                    try {
                        const fallback = yield this.snapshotStore.readDefault({
                            epoch: meta.epoch,
                        });
                        if (fallback &&
                            fallback.bytes.byteLength > EMPTY_YJS_UPDATE_MAX_BYTES) {
                            stored = fallback.meta;
                            defaultBytes = fallback.bytes;
                        }
                    }
                    catch (error) {
                        this.consoleHandler("Firestore sync error", error);
                        this.scheduleHydrateRetry();
                        return false;
                    }
                    if (hydrateGen !== this.snapshotHydrateGen)
                        return false;
                }
                if (!stored) {
                    // Missing path + no default object: inline snapshot or first write.
                    this.applyInlineContent(inlineMeta, false);
                    return hydrateGen === this.snapshotHydrateGen;
                }
                const skipApply = !!meta.snapshotSV &&
                    stateVectorCovers(this.lastPersistedSV, meta.snapshotSV);
                if (skipApply) {
                    this.hasRemoteContent = true;
                    // `snapshotSV` names the Storage snapshot, not inline bytes an older
                    // replica folded beside it: always merge those.
                    this.applyInlineContent(inlineMeta, true);
                    return hydrateGen === this.snapshotHydrateGen;
                }
                let bytes = defaultBytes;
                if (!bytes) {
                    try {
                        bytes = yield this.snapshotStore.read(stored);
                    }
                    catch (error) {
                        this.consoleHandler("Firestore sync error", error);
                        this.scheduleHydrateRetry();
                        return false;
                    }
                }
                if (hydrateGen !== this.snapshotHydrateGen)
                    return false;
                this.hasRemoteContent = true;
                this.clearFoldBackoff();
                this.firebaseDataLastUpdatedAt = new Date().getTime();
                this.applySnapshotBytes(bytes);
                const appliedSv = (_a = meta.snapshotSV) !== null && _a !== void 0 ? _a : stateVectorFromUpdate(bytes);
                this.lastPersistedSV = mergeStateVectors(this.lastPersistedSV, appliedSv);
                this.applyInlineContent(inlineMeta, true);
                if (defaultBytes) {
                    void stampSnapshotMeta({
                        db: this.db,
                        documentPath: this.documentPath,
                        meta: stored,
                        snapshotSV: appliedSv,
                    }).catch((error) => {
                        this.consoleHandler("stamp snapshot meta error", error);
                    });
                }
                return true;
            }
            this.applyInlineContent(meta, false);
            return true;
        });
        /**
         * Apply the inline `content` snapshot. `besideStore`: the shard also has a
         * Storage snapshot, so `snapshotSV` describes that one and cannot vouch for
         * these bytes (a replica without the store folded them there, DEV-353).
         * Apply them unconditionally: the merge is idempotent, and a state vector
         * cannot show a delete-only change. The next store fold removes them.
         */
        this.applyInlineContent = (meta, besideStore) => {
            const content = meta.content;
            if (!content)
                return;
            this.hasRemoteContent = true;
            const contentSV = besideStore || !meta.snapshotSV
                ? stateVectorFromUpdate(content)
                : meta.snapshotSV;
            const covered = !besideStore &&
                !!meta.snapshotSV &&
                stateVectorCovers(this.lastPersistedSV, meta.snapshotSV);
            if (covered)
                return;
            this.clearFoldBackoff();
            this.firebaseDataLastUpdatedAt = new Date().getTime();
            this.applySnapshotBytes(content);
            this.lastPersistedSV = mergeStateVectors(this.lastPersistedSV, contentSV);
        };
        this.trackMesh = () => {
            if (this.unsubscribeMesh)
                this.unsubscribeMesh();
            if (this.meshRetryTimeout) {
                clearTimeout(this.meshRetryTimeout);
                delete this.meshRetryTimeout;
            }
            this.unsubscribeMesh = onSnapshot(collection(this.db, `${this.documentPath}/instances`), (snapshot) => {
                this.meshRetryAttempt = 0;
                this.clients = [];
                snapshot.forEach((doc) => {
                    this.clients.push(doc.id);
                });
                const mesh = createGraph(this.clients);
                // a -> b, c; a is the sender and b, c are receivers
                const receivers = mesh[this.uid]; // this user's receivers
                const senders = Object.keys(mesh).filter((v, i) => mesh[v] && mesh[v].length && mesh[v].includes(this.uid)); // this user's senders
                this.peersReceivers = this.connectToPeers(receivers, this.peersReceivers, true);
                this.peersSenders = this.connectToPeers(senders, this.peersSenders, false);
            }, (error) => {
                this.consoleHandler("Creating peer mesh error", error);
                if (error.code === "permission-denied") {
                    if (this.onDeleted)
                        this.onDeleted();
                    return;
                }
                this.scheduleMeshRetry();
            });
        };
        this.reconnect = () => {
            if (this.recreateTimeout)
                clearTimeout(this.recreateTimeout);
            this.recreateTimeout = setTimeout(() => __awaiter(this, void 0, void 0, function* () {
                this.consoleHandler("triggering reconnect", this.uid);
                // Soft reconnect: tear down mesh and instance only. Do NOT call destroy() so we keep
                // doc update handler and trackData — Firestore writes and onSaving keep working when offline.
                // Leave cacheTimeout and firestoreTimeout running: they carry local edits
                // to Firestore, and nothing re-arms them until the next edit (DEV-1099).
                if (this.unsubscribeMesh) {
                    this.unsubscribeMesh();
                    delete this.unsubscribeMesh;
                }
                yield deleteInstance(this.db, this.documentPath, this.uid);
                if (this.peersRTC.receivers) {
                    Object.values(this.peersRTC.receivers).forEach((receiver) => receiver.destroy());
                    this.peersRTC.receivers = {};
                }
                if (this.peersRTC.senders) {
                    Object.values(this.peersRTC.senders).forEach((sender) => sender.destroy());
                    this.peersRTC.senders = {};
                }
                this.clients = [];
                this.peersReceivers = new Set([]);
                this.peersSenders = new Set([]);
                try {
                    const data = yield initiateInstance(this.db, this.documentPath);
                    this.uid = data.uid;
                    this.timeOffset = data.offset;
                    this.trackMesh();
                    // instanceConnection "closed" listener was never removed, no need to re-add
                }
                catch (error) {
                    this.consoleHandler("Could not connect to a peer network.");
                }
            }), 200);
        };
        this.trackConnections = () => __awaiter(this, void 0, void 0, function* () {
            const clients = this.clients.length;
            let connected = 0;
            Object.values(this.peersRTC.receivers).forEach((receiver) => {
                if (receiver.connection !== "closed")
                    connected++;
            });
            Object.values(this.peersRTC.senders).forEach((sender) => {
                if (sender.connection !== "closed")
                    connected++;
            });
            if (clients > 1 && connected <= 0) {
                // we have lost connection with all peers
                // trigger re-generation of the graph/mesh
                this.reconnect();
            }
        });
        this.connectToPeers = (newPeers, oldPeers, isCaller) => {
            if (!newPeers)
                return new Set([]);
            // We must:
            // 1. remove obselete peers
            // 2. add new peers
            // 3. no change to same peers
            const getNewPeers = refreshPeers(newPeers, oldPeers);
            const peersType = isCaller ? "receivers" : "senders";
            if (!this.peersRTC[peersType])
                this.peersRTC[peersType] = {};
            if (getNewPeers.obselete && getNewPeers.obselete.length) {
                // Old peers, remove them
                getNewPeers.obselete.forEach((peerUid) => __awaiter(this, void 0, void 0, function* () {
                    if (this.peersRTC[peersType][peerUid]) {
                        yield this.peersRTC[peersType][peerUid].destroy();
                        delete this.peersRTC[peersType][peerUid];
                    }
                }));
            }
            if (getNewPeers.new && getNewPeers.new.length) {
                // New peers, initiate new connection to them
                getNewPeers.new.forEach((peerUid) => __awaiter(this, void 0, void 0, function* () {
                    if (this.peersRTC[peersType][peerUid]) {
                        yield this.peersRTC[peersType][peerUid].destroy();
                        delete this.peersRTC[peersType][peerUid];
                    }
                    this.peersRTC[peersType][peerUid] = new WebRtc({
                        firebaseApp: this.firebaseApp,
                        ydoc: this.doc,
                        awareness: this.awareness,
                        instanceConnection: this.instanceConnection,
                        documentPath: this.documentPath,
                        uid: this.uid,
                        peerUid,
                        isCaller,
                        localEpoch: () => this.hydratedEpoch,
                    });
                }));
            }
            return new Set(newPeers);
        };
        this.sendDataToPeers = ({ from, message, data, }) => {
            const epoch = !message && data && typeof this.hydratedEpoch === "number"
                ? this.hydratedEpoch
                : undefined;
            const payload = epoch === undefined ? { message, data } : { message, data, epoch };
            if (this.peersRTC) {
                if (this.peersRTC.receivers) {
                    Object.keys(this.peersRTC.receivers).forEach((receiver) => {
                        if (receiver !== from) {
                            const rtc = this.peersRTC.receivers[receiver];
                            rtc.sendData(payload);
                        }
                    });
                }
                if (this.peersRTC.senders) {
                    Object.keys(this.peersRTC.senders).forEach((sender) => {
                        if (sender !== from) {
                            const rtc = this.peersRTC.senders[sender];
                            rtc.sendData(payload);
                        }
                    });
                }
            }
        };
        this.scheduleSaveRetry = () => {
            if (this.saveRetryTimeout)
                return;
            this.saveRetryTimeout = setTimeout(() => {
                this.saveRetryTimeout = undefined;
                if (this.serverReady)
                    this.sendToFirestoreQueue();
            }, this.maxFirestoreWait);
        };
        /**
         * Adopt snapshot bytes that already live off-Firestore (client Storage
         * fallback after an empty hydrate). Applies as a remote update so the
         * pack is not queued as a local first-write, and advances
         * `lastPersistedSV` so the next save is a small `updates/*` delta.
         */
        this.adoptPersistedSnapshot = (bytes) => {
            if (bytes.byteLength <= EMPTY_YJS_UPDATE_MAX_BYTES)
                return;
            Y.applyUpdate(this.doc, bytes, FIREBASE_UPDATE_ORIGIN);
            this.hasRemoteContent = true;
            this.lastPersistedSV = mergeStateVectors(this.lastPersistedSV, stateVectorFromUpdate(bytes));
        };
        this.saveToFirestore = () => __awaiter(this, void 0, void 0, function* () {
            if (this.saveInFlight) {
                this.saveQueued = true;
                return;
            }
            this.saveInFlight = true;
            this.saveStartedAt = Date.now();
            if (this.firestoreTimeout) {
                clearTimeout(this.firestoreTimeout);
                this.firestoreTimeout = undefined;
            }
            let flushQueuedAfterSuccess = false;
            let foldAfterSave = false;
            try {
                this.savePhase = "local-flush";
                const flushStartedAt = Date.now();
                yield this.flushSaveToLocal({ localEditsOnly: true });
                this.lastLocalFlushMs = Date.now() - flushStartedAt;
                if (!this.serverReady || this.epochReplaced) {
                    this.saveQueued = false;
                    return;
                }
                if (this.hydratedEpoch === undefined) {
                    this.saveQueued = true;
                    this.scheduleSaveRetry();
                    return;
                }
                this.savePhase = "encode";
                try {
                    this.assertCanWriteFirestore();
                    if (!this.hasRemoteContent) {
                        yield this.writeFirstSnapshot(this.collectFullState(this.encodeFullState()));
                    }
                    else {
                        // A routine append only needs the delta. The full state is encoded
                        // lazily, by the paths that write a snapshot (DEV-358: on a large
                        // shard the eager encode cost ~100-150 ms of main thread per save).
                        foldAfterSave = yield this.appendDelta();
                    }
                    this.scheduledFirstAt = undefined;
                    yield this.deleteLocal();
                    this.lastSaveDurationMs =
                        this.saveStartedAt !== undefined
                            ? Date.now() - this.saveStartedAt
                            : null;
                    if (this.onSaving)
                        this.onSaving(false);
                    flushQueuedAfterSuccess = this.saveQueued;
                    this.saveQueued = false;
                    if (foldAfterSave)
                        this.scheduleFold();
                }
                catch (error) {
                    if (error instanceof FirestoreWriteDeferred) {
                        this.saveQueued = true;
                        this.scheduleSaveRetry();
                        return;
                    }
                    if (error instanceof EpochMismatchError) {
                        this.enterEpochReplace(error.actual);
                        this.saveQueued = false;
                        return;
                    }
                    if (error instanceof FirestoreWriteStopped || this.epochReplaced) {
                        this.saveQueued = false;
                        return;
                    }
                    this.consoleHandler("saveToFirestore: CAUGHT error", error);
                    const reason = error && typeof error === "object" && "reason" in error
                        ? error.reason
                        : undefined;
                    if (reason === "size-abort" || reason === "compact-required") {
                        this.saveQueued = false;
                        return;
                    }
                    const code = error && typeof error === "object" && "code" in error
                        ? String(error.code)
                        : undefined;
                    const saveReason = reason === "save-timeout" ? "save-timeout" : "save-failed";
                    if (this.onSaveError) {
                        this.onSaveError(error, this.saveContext(Y.encodeStateAsUpdate(this.doc).byteLength, saveReason, { code }));
                    }
                    this.scheduleSaveRetry();
                }
            }
            finally {
                this.saveInFlight = false;
                this.saveStartedAt = undefined;
                this.savePhase = undefined;
                this.saveWriteStartedAt = undefined;
            }
            if (flushQueuedAfterSuccess) {
                this.sendToFirestoreQueue();
            }
        });
        this.abortSize = (byteLength, message) => {
            const err = Object.assign(new Error(message), {
                reason: "size-abort",
            });
            if (this.onSaveError) {
                this.onSaveError(err, this.saveContext(byteLength, "size-abort"));
            }
            throw err;
        };
        this.clearFoldBackoff = () => {
            this.foldBackoffUntil = undefined;
            this.foldAbortedAtSnapshotSV = undefined;
            this.foldAbortReported = false;
        };
        this.beginFoldBackoff = () => {
            this.foldBackoffUntil = Date.now() + FOLD_BACKOFF_MS;
            this.foldAbortedAtSnapshotSV = this.lastPersistedSV;
        };
        this.shouldSkipFold = () => {
            if (this.foldBackoffUntil === undefined)
                return false;
            if (Date.now() >= this.foldBackoffUntil) {
                this.foldBackoffUntil = undefined;
                return false;
            }
            return true;
        };
        this.emitCompactRequired = (byteLength) => {
            const err = Object.assign(new Error("y-fire: snapshot exceeds Firestore 1 MiB limit; compact required"), { reason: "compact-required" });
            if (!this.foldAbortReported) {
                this.foldAbortReported = true;
                if (this.onSaveError) {
                    this.onSaveError(err, this.saveContext(byteLength, "compact-required"));
                }
            }
            return err;
        };
        this.applyFoldSuccess = (fold, listed) => {
            if (fold.kind === "warn" && this.onSaveWarning) {
                this.onSaveWarning(this.saveContext(fold.byteLength, "size-warn"));
            }
            Y.applyUpdate(this.doc, fold.snapshot, FIREBASE_UPDATE_ORIGIN);
            // Persist the written snapshot's SV, not the live doc: concurrent local
            // edits during the fold await must remain unpersisted for the next append.
            this.lastPersistedSV = mergeStateVectors(this.lastPersistedSV, stateVectorFromUpdate(fold.snapshot));
            const foldedIds = new Set(listed.map((item) => item.id));
            this.listedUpdates = this.listedUpdates.filter((u) => !foldedIds.has(u.id));
            this.updateDocCount = this.listedUpdates.length;
            this.updateTotalBytes = this.listedUpdates.reduce((sum, u) => sum + u.update.byteLength, 0);
            for (const item of listed) {
                this.appliedUpdateIds.delete(item.id);
            }
            this.clearFoldBackoff();
        };
        this.writeForcedSnapshot = (localUpdate) => __awaiter(this, void 0, void 0, function* () {
            // Callers encode `localUpdate` synchronously just before this call.
            const sentDeletes = this.snapshotUnpersistedDeletes();
            const listed = this.updatesAccessDenied
                ? []
                : this.listedUpdates.length > 0
                    ? this.listedUpdates.slice()
                    : yield listUpdates(this.db, this.documentPath, this.epochField);
            this.assertCanWriteFirestore();
            const fold = yield foldUpdates({
                db: this.db,
                documentPath: this.documentPath,
                listed,
                localUpdate,
                documentMapper: this.documentMapper,
                maxContentBytes: this.maxContentBytes,
                force: true,
                snapshotStore: this.snapshotStore,
                expectedEpoch: this.hydratedEpoch,
                epochField: this.epochField,
            });
            if (fold.status === "abort") {
                this.beginFoldBackoff();
                throw this.emitCompactRequired(fold.byteLength);
            }
            if (fold.status !== "ok")
                return;
            this.applyFoldSuccess(fold, listed);
            this.markDeletesPersisted(sentDeletes);
        });
        /** The next snapshot write is measured against Firestore's `content` cap. */
        this.writesInline = () => !this.snapshotStore ||
            (this.snapshotStore.storeFromBytes !== undefined && !this.snapshotInStore);
        /** An inline snapshot over the cap has nowhere to go. */
        this.inlineCapIsFinal = () => this.writesInline() &&
            !storeLiftsContentCap(this.snapshotStore, this.maxContentBytes);
        this.writeFirstSnapshot = (localUpdate) => __awaiter(this, void 0, void 0, function* () {
            const svAtEncode = Y.encodeStateVector(this.doc);
            const sentDeletes = this.snapshotUnpersistedDeletes();
            if (this.inlineCapIsFinal()) {
                const kind = contentSizeKind(localUpdate.byteLength, this.maxContentBytes);
                if (kind === "abort") {
                    this.abortSize(localUpdate.byteLength, "y-fire: encoded content exceeds Firestore 1 MiB limit");
                }
                if (kind === "warn" && this.onSaveWarning) {
                    this.onSaveWarning(this.saveContext(localUpdate.byteLength, "size-warn"));
                }
            }
            this.assertCanWriteFirestore();
            const result = yield this.awaitWithSaveTimeout(writeSnapshot({
                db: this.db,
                documentPath: this.documentPath,
                content: localUpdate,
                documentMapper: this.documentMapper,
                snapshotStore: this.snapshotStore,
                expectedEpoch: this.hydratedEpoch,
                epochField: this.epochField,
            }));
            if (result.outcome === "exists") {
                this.hasRemoteContent = true;
                // Remote pack already on Storage. Apply it when this tab does not
                // already cover that SV, then WAL from the remote snapshot — not
                // a second dump, and not a stranded empty replica.
                let remoteBytes;
                let remoteSv = result.snapshotSV;
                if (this.snapshotStore && result.contentStoragePath) {
                    try {
                        remoteBytes = yield this.snapshotStore.read({
                            path: result.contentStoragePath,
                        });
                        remoteSv = remoteSv !== null && remoteSv !== void 0 ? remoteSv : stateVectorFromUpdate(remoteBytes);
                    }
                    catch (error) {
                        this.consoleHandler("exists snapshot SV read error", error);
                    }
                }
                if (remoteBytes &&
                    remoteBytes.byteLength > EMPTY_YJS_UPDATE_MAX_BYTES &&
                    (!remoteSv ||
                        !stateVectorCovers(Y.encodeStateVector(this.doc), remoteSv))) {
                    Y.applyUpdate(this.doc, remoteBytes, FIREBASE_UPDATE_ORIGIN);
                }
                if (remoteSv) {
                    this.lastPersistedSV = mergeStateVectors(this.lastPersistedSV, remoteSv);
                }
                yield this.appendDelta();
                return;
            }
            this.hasRemoteContent = true;
            this.lastPersistedSV = mergeStateVectors(this.lastPersistedSV, svAtEncode);
            this.markDeletesPersisted(sentDeletes);
        });
        /** Full-state encode, timed into {@link lastEncodeMs}. */
        this.encodeFullState = () => {
            const encodeStartedAt = Date.now();
            const bytes = Y.encodeStateAsUpdate(this.doc);
            this.lastEncodeMs = Date.now() - encodeStartedAt;
            this.reportWork("full-encode", this.lastEncodeMs, bytes);
            return bytes;
        };
        /**
         * `localUpdate` without the text of deleted items this doc still keeps
         * (DEV-137). An UndoManager keeps deleted items so it can restore them, so
         * a long editing session carries every pasted-then-deleted block in the full
         * encode. A fresh doc garbage-collects them on apply. Only paid when the raw
         * encode is near the Firestore cap, and never for a snapshot in the store.
         */
        this.collectFullState = (localUpdate) => {
            if (!this.writesInline() ||
                contentSizeKind(localUpdate.byteLength, this.maxContentBytes) === "ok") {
                return localUpdate;
            }
            const startedAt = Date.now();
            const collected = unionYjsBytes([localUpdate]);
            this.reportWork("collect-encode", Date.now() - startedAt, collected);
            return collected.byteLength < localUpdate.byteLength
                ? collected
                : localUpdate;
        };
        /** Returns true when the append landed and a fold may be due. */
        this.appendDelta = () => __awaiter(this, void 0, void 0, function* () {
            if (this.updatesAccessDenied) {
                yield this.writeForcedSnapshot(this.encodeFullState());
                return false;
            }
            const encodeStartedAt = Date.now();
            const svAtEncode = Y.encodeStateVector(this.doc);
            const sentDeletes = this.snapshotUnpersistedDeletes();
            // Only deletions a reader of the persisted updates may lack, not the
            // doc's whole delete set (DEV-356). A save with nothing new is empty.
            const delta = encodeDeltaWithDeleteRanges(this.doc, this.lastPersistedSV, sentDeletes);
            this.lastEncodeMs = Date.now() - encodeStartedAt;
            this.reportWork("delta-encode", this.lastEncodeMs, delta);
            if (delta.byteLength <= EMPTY_YJS_UPDATE_MAX_BYTES) {
                return false;
            }
            const kind = contentSizeKind(delta.byteLength, this.maxContentBytes);
            if (kind === "abort") {
                yield this.writeForcedSnapshot(this.encodeFullState());
                return false;
            }
            const seq = this.lastSeq + 1;
            let result;
            try {
                this.assertCanWriteFirestore();
                result = yield this.awaitWithSaveTimeout(appendUpdate(this.db, this.documentPath, {
                    update: delta,
                    seq,
                    epoch: this.hydratedEpoch,
                    clientId: this.uid,
                }));
            }
            catch (error) {
                // Create already committed / lost ack.
                if (isAlreadyExistsError(error)) {
                    const id = updateIdFromAlreadyExistsError(error);
                    result = id ? { id } : undefined;
                }
                else if (error instanceof EpochMismatchError) {
                    this.enterEpochReplace(error.actual);
                    return false;
                }
                else if (isAppendEpochFenceError(error)) {
                    const advanced = yield this.epochAdvancedOnServer();
                    if (advanced !== null) {
                        this.enterEpochReplace(advanced);
                        return false;
                    }
                    throw error;
                }
                else {
                    throw error;
                }
            }
            if (this.epochReplaced)
                return false;
            this.lastSeq = seq;
            if (result === null || result === void 0 ? void 0 : result.id)
                this.appliedUpdateIds.add(result.id);
            this.lastPersistedSV = mergeStateVectors(this.lastPersistedSV, svAtEncode);
            this.markDeletesPersisted(sentDeletes);
            return true;
        });
        this.scheduleFold = () => {
            if (this.foldInFlight) {
                this.foldQueued = true;
                return;
            }
            this.foldInFlight = true;
            enqueueTabFold(() => __awaiter(this, void 0, void 0, function* () {
                try {
                    yield this.maybeFold();
                }
                finally {
                    this.foldInFlight = false;
                    if (this.foldQueued) {
                        this.foldQueued = false;
                        this.scheduleFold();
                    }
                }
            }));
        };
        this.maybeFold = () => __awaiter(this, void 0, void 0, function* () {
            if (this.epochReplaced || this.hydratedEpoch === undefined)
                return;
            if (this.shouldSkipFold())
                return;
            const bytesThreshold = Math.floor(this.maxContentBytes * this.foldBytesFraction);
            if (this.updateDocCount < this.foldUpdateThreshold &&
                this.updateTotalBytes < bytesThreshold) {
                return;
            }
            // Encode only once a fold is due (DEV-358). The union below contains
            // every struct of this replica, so on a GC'd doc already over the cap
            // the union cannot fit either: skip it. On a large registry that union
            // took 4-5 s of main thread before failing the same way. Measure it
            // without deleted text the doc only keeps for undo (DEV-137).
            const localUpdate = this.collectFullState(this.encodeFullState());
            const sentDeletes = this.snapshotUnpersistedDeletes();
            if (this.inlineCapIsFinal() &&
                this.doc.gc &&
                contentSizeKind(localUpdate.byteLength, this.maxContentBytes) === "abort") {
                this.beginFoldBackoff();
                this.emitCompactRequired(localUpdate.byteLength);
                return;
            }
            try {
                const listed = this.listedUpdates.slice();
                this.assertCanWriteFirestore();
                const fold = yield foldUpdates({
                    db: this.db,
                    documentPath: this.documentPath,
                    listed,
                    localUpdate,
                    documentMapper: this.documentMapper,
                    maxContentBytes: this.maxContentBytes,
                    snapshotStore: this.snapshotStore,
                    expectedEpoch: this.hydratedEpoch,
                    epochField: this.epochField,
                });
                if (fold.status === "abort") {
                    this.beginFoldBackoff();
                    this.emitCompactRequired(fold.byteLength);
                    return;
                }
                if (fold.status !== "ok")
                    return;
                this.applyFoldSuccess(fold, listed);
                this.markDeletesPersisted(sentDeletes);
            }
            catch (error) {
                if (error instanceof EpochMismatchError) {
                    this.enterEpochReplace(error.actual);
                    return;
                }
                if (error instanceof FirestoreWriteStopped ||
                    error instanceof FirestoreWriteDeferred) {
                    return;
                }
                this.consoleHandler("foldUpdates error", error);
            }
        });
        this.sendToFirestoreQueue = () => {
            var _a;
            if (this.onSaving)
                this.onSaving(true);
            if (this.scheduledFirstAt === undefined) {
                this.scheduledFirstAt = Date.now();
            }
            if (this.saveInFlight) {
                this.saveQueued = true;
                return;
            }
            const now = Date.now();
            const elapsedSinceScheduled = now - ((_a = this.scheduledFirstAt) !== null && _a !== void 0 ? _a : now);
            if (this.serverReady && elapsedSinceScheduled > this.maxFirestoreDeferral) {
                if (this.firestoreTimeout) {
                    clearTimeout(this.firestoreTimeout);
                    this.firestoreTimeout = undefined;
                }
                void this.saveToFirestore();
                return;
            }
            if (this.firestoreTimeout)
                clearTimeout(this.firestoreTimeout);
            this.firestoreTimeout = setTimeout(() => {
                var _a;
                const tickNow = Date.now();
                const elapsedSinceLastFirebaseUpdate = tickNow - this.firebaseDataLastUpdatedAt;
                const elapsedSinceScheduledTick = tickNow - ((_a = this.scheduledFirstAt) !== null && _a !== void 0 ? _a : tickNow);
                const shouldSave = this.serverReady &&
                    (elapsedSinceLastFirebaseUpdate > this.maxFirestoreWait ||
                        elapsedSinceScheduledTick > this.maxFirestoreDeferral);
                if (shouldSave) {
                    this.saveToFirestore();
                }
                else {
                    this.sendToFirestoreQueue();
                }
            }, this.maxFirestoreWait);
        };
        this.sendCache = (from) => {
            this.sendDataToPeers({
                from,
                message: null,
                data: this.cache,
            });
            this.cache = null;
            this.cacheUpdateCount = 0;
            this.sendToFirestoreQueue();
        };
        this.sendToQueue = ({ from, update }) => {
            if (from === this.uid) {
                if (this.cacheTimeout)
                    clearTimeout(this.cacheTimeout);
                this.cache = this.cache ? Y.mergeUpdates([this.cache, update]) : update;
                this.cacheUpdateCount++;
                if (this.cacheUpdateCount >= this.maxCacheUpdates) {
                    // if the cache was already merged 20 times (this.maxCacheUpdates), send
                    // the updates in cache to the peers
                    this.sendCache(from);
                }
                else {
                    // Wait to see if the user make other changes
                    // if the user does not make changes for the next 500ms
                    // send updates in cache to the peers
                    this.cacheTimeout = setTimeout(() => {
                        this.sendCache(from);
                    }, this.maxRTCWait);
                }
            }
            else {
                // this update was from a peer, not this user
                this.sendDataToPeers({
                    from,
                    message: null,
                    data: update,
                });
            }
        };
        this.trackDeletes = (transaction) => {
            if (transaction.origin === FIREBASE_UPDATE_ORIGIN)
                return;
            if (transaction.deleteSet.clients.size === 0)
                return;
            addDeleteRanges(this.unpersistedDeletes, transaction.deleteSet);
        };
        /** Copy of {@link unpersistedDeletes}, taken when a write encodes the doc. */
        this.snapshotUnpersistedDeletes = () => {
            const copy = new Map();
            addDeleteRanges(copy, this.unpersistedDeletes);
            return copy;
        };
        /** A write carrying `sent` landed: those deletions are persisted. */
        this.markDeletesPersisted = (sent) => {
            if (sent.size === 0)
                return;
            this.unpersistedDeletes = subtractDeleteRanges(this.unpersistedDeletes, sent);
        };
        this.updateHandler = (update, origin) => {
            // Origin can be of the following types
            // 1. User typed something -> origin: object
            // 2. User loaded something from local store -> origin: object
            // 3. User received update from a peer -> origin: string = peer uid
            // 4. User received update from Firestore -> origin: string = 'origin:firebase/update'
            // 5. Update triggered because user applied updates from the above sources -> origin: string = uid
            if (origin !== this.uid) {
                // We will not allow no. 5. to propagate any further
                // Peers and Firestore pass a string origin (no. 3 and 4).
                const remote = typeof origin === "string";
                // Apply updates received from no. 1 and 2 -> triggers no. 5. The doc
                // already holds this update, so this is a no-op; skip it for no. 3
                // and 4, where it would decode a possibly multi-MB update twice.
                if (!remote)
                    Y.applyUpdate(this.doc, update, this.uid); // the third parameter sets the transaction-origin
                // Convert no. 1 and 2 to uid, because we want these to eventually trigger 'save' to Firestore
                // sendToQueue method will either:
                // 1. save origin:uid to Firestore (and send to peers through WebRtc)
                // 2. send updates from other origins through WebRtc only
                this.sendToQueue({
                    from: typeof origin === "string" ? origin : this.uid,
                    update,
                });
                this.scheduleSaveToLocal(remote);
            }
        };
        this.awarenessUpdateHandler = ({ added, updated, removed, }, origin) => {
            const changedClients = added.concat(updated).concat(removed);
            this.sendDataToPeers({
                from: origin !== "local" ? origin : this.uid,
                message: "awareness",
                data: awarenessProtocol.encodeAwarenessUpdate(this.awareness, changedClients),
            });
        };
        this.flushOnHide = () => {
            if (!this.serverReady) {
                void this.flushSaveToLocal();
                return;
            }
            if (this.firestoreTimeout || this.cache) {
                void this.saveToFirestore();
                return;
            }
            void this.flushSaveToLocal();
        };
        this.onVisibilityChange = () => {
            if (document.visibilityState === "hidden") {
                this.flushOnHide();
            }
            else if (document.visibilityState === "visible") {
                if (this.dataListenerPaused) {
                    this.trackData();
                }
            }
        };
        this.onPageShow = () => {
            if (this.dataListenerPaused) {
                this.trackData();
            }
        };
        this.consoleHandler = (message, data = null) => {
            console.log("Provider:", this.documentPath, `this client: ${this.uid}`, message, data);
        };
        // use destroy directly if you don't need arguements
        // otherwise use kill
        this.destroy = () => {
            // we have to create a separate function here
            // because beforeunload only takes this.destroy
            // and not this.destroy() or with this.destroy(args)
            void this.kill();
        };
        // Initializing values
        this.firebaseApp = firebaseApp;
        this.db = getFirestore(this.firebaseApp);
        this.doc = ydoc;
        this.documentPath = path;
        if (docMapper)
            this.documentMapper = docMapper;
        if (maxUpdatesThreshold)
            this.maxCacheUpdates = maxUpdatesThreshold;
        if (maxWaitTime)
            this.maxRTCWait = maxWaitTime;
        if (maxWaitFirestoreTime)
            this.maxFirestoreWait = maxWaitFirestoreTime;
        if (maxFirestoreDeferral)
            this.maxFirestoreDeferral = maxFirestoreDeferral;
        if (maxContentBytes)
            this.maxContentBytes = maxContentBytes;
        if (foldUpdateThreshold)
            this.foldUpdateThreshold = foldUpdateThreshold;
        if (foldBytesFraction)
            this.foldBytesFraction = foldBytesFraction;
        if (epochField)
            this.epochField = epochField;
        if (saveTimeoutMs !== undefined)
            this.saveTimeoutMs = saveTimeoutMs;
        if (snapshotStore)
            this.snapshotStore = snapshotStore;
        if (onMainThreadWork)
            this.onMainThreadWork = onMainThreadWork;
        this.persistenceMode = persistence !== null && persistence !== void 0 ? persistence : "indexeddb";
        this.persistenceAdapter = createPersistenceAdapter(this.persistenceMode);
        this.awareness = new awarenessProtocol.Awareness(this.doc);
        // Deletions already in a doc handed to the provider were never written
        // by it: treat them as unpersisted. Track every later one from here, so
        // none is missed before init() attaches the update handler.
        if (this.doc.store.clients.size > 0) {
            addDeleteRanges(this.unpersistedDeletes, Y.createDeleteSetFromStructStore(this.doc.store));
        }
        this.doc.on("afterTransaction", this.trackDeletes);
        // Initialize the provider
        const init = this.init();
    }
}
/** Save stays queued until a server snapshot pins hydratedEpoch. */
class FirestoreWriteDeferred extends Error {
    constructor() {
        super("y-fire: Firestore write deferred until epoch hydrate");
        this.name = "FirestoreWriteDeferred";
    }
}
/** Replica is done writing (epoch replace already entered or in progress). */
class FirestoreWriteStopped extends Error {
    constructor() {
        super("y-fire: Firestore write stopped after epoch replace");
        this.name = "FirestoreWriteStopped";
    }
}
function isAppendEpochFenceError(error) {
    if (error instanceof EpochMismatchError)
        return true;
    if (!error || typeof error !== "object" || !("code" in error))
        return false;
    const code = String(error.code);
    return code === "permission-denied" || code === "firestore/permission-denied";
}
