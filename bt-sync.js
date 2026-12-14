/* BlindTrainer — sauvegarde partagée de la progression (PC + téléphone).
 *
 * Les morceaux « maîtrisés » (validés) sont rangés dans une playlist privée de TON compte Spotify,
 * « BlindTrainer · Maîtrisés ». Le PC et le téléphone la lisent et l'écrivent : la progression suit
 * partout, et elle survit à un navigateur vidé, à une coupure réseau, à un changement de téléphone…
 *
 * Règles de sûreté (pour ne plus jamais perdre sa progression) :
 *  - un morceau n'est retiré que sur une action explicite (« remettre à zéro ») ;
 *  - un chargement raté ne touche jamais à la sauvegarde ;
 *  - chaque validation est d'abord notée sur l'appareil (file d'attente), puis envoyée à Spotify
 *    dès que possible, avec réessais automatiques ;
 *  - si la playlist de sauvegarde a disparu, elle est recréée à partir de la copie de l'appareil.
 *
 * Ce fichier est IDENTIQUE dans BlindTrainer (téléphone) et BlindTrainerPC : modifier les deux.
 * Script classique (pas un module) : expose window.BTSync.
 */
(function (root) {
    "use strict";

    const NAME = "BlindTrainer · Maîtrisés";
    const TAG = "[BT-MASTERED]";
    const TEXT = "Morceaux que tu connais : BlindTrainer (PC et téléphone) ne te les propose plus. Retire un titre d'ici pour le réviser.";
    const MIX_RE = /\[BT-MIX ([^\]]*)\]/;
    const LAST_RE = /\[BT-LAST ([A-Za-z0-9]+)\]/;
    const ID_RE = /^[A-Za-z0-9]{22}$/;
    const BATCH = 100;

    // Spotify renvoie la description avec des entités HTML (&#x2F; &amp; …).
    function decode(s) {
        return String(s || "")
            .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
            .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d))
            .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
            .replace(/&amp;/g, "&");
    }
    const ownerOf = p => p?.owner?.id ?? p?.ownerId;

    /** La playlist de sauvegarde ? (on la cache dans les listes de playlists) */
    function isMastered(p) { return !!p && (decode(p.description).includes(TAG) || p.name === NAME); }
    /** Ids des playlists d'origine d'un mélange créé par BlindTrainer PC, ou null. */
    function mixSources(p) {
        const m = decode(p?.description).match(MIX_RE);
        return m ? m[1].split(",").map(s => s.trim()).filter(Boolean) : null;
    }
    function mixDescription(sourceIds, names) {
        let d = `[BT-MIX ${sourceIds.join(",")}] Mélange BlindTrainer : ${names.join(" + ")}`;
        return d.length > 300 ? d.slice(0, 299) + "…" : d;
    }
    const trackUri = id => "spotify:track:" + id;

    // --- Opérations sur les playlists (formats 2026 + repli sur les anciens) --------------
    function playlistOps(api) {
        let delStyle = "items";
        return {
            async create(name, description) {
                const p = await api("POST", "/me/playlists", { name, description, public: false });
                if (!p?.id) throw new Error("Création de playlist : réponse inattendue");
                return p;
            },
            async add(id, uris) {
                for (let i = 0; i < uris.length; i += BATCH) {
                    await api("POST", `/playlists/${id}/items`, { uris: uris.slice(i, i + BATCH) });
                }
            },
            async remove(id, uris) {
                for (let i = 0; i < uris.length; i += BATCH) {
                    const list = uris.slice(i, i + BATCH).map(uri => ({ uri }));
                    try {
                        await api("DELETE", `/playlists/${id}/items`, { [delStyle]: list });
                    } catch (e) {
                        if (e.status !== 400) throw e;
                        delStyle = delStyle === "items" ? "tracks" : "items";
                        await api("DELETE", `/playlists/${id}/items`, { [delStyle]: list });
                    }
                }
            },
            update(id, fields) { return api("PUT", `/playlists/${id}`, fields); },
            async unfollow(id) {
                const uri = "spotify:playlist:" + id;
                try {
                    await api("DELETE", "/me/library?uris=" + encodeURIComponent(uri));
                } catch (e) {
                    if (e.status !== 400) throw e;
                    await api("DELETE", "/me/library", { uris: [uri] });
                }
            },
            async readIds(id) {
                const ids = [];
                let url = `/playlists/${id}/items?limit=100`;
                let seen = 0;
                while (url) {
                    const page = await api("GET", url);
                    for (const e of page?.items || []) {
                        seen++;
                        const t = e?.item ?? e?.track;
                        if (t?.id) ids.push(t.id);
                    }
                    url = page?.next || null;
                }
                // Garde-fou : des entrées mais aucun id lisible = format inconnu, on ne s'y fie pas.
                if (seen > 0 && ids.length === 0) {
                    const err = new Error("Réponse Spotify illisible pour la sauvegarde");
                    err.status = 0;
                    throw err;
                }
                return ids;
            },
        };
    }

    // --- Sauvegarde -------------------------------------------------------------------------
    /**
     * @param {object} o
     * @param {Function|null} o.api  (method, path, body) => Promise<json|null> ; rejette une erreur avec .status.
     *                               null = mode local (démo) : rien n'est envoyé.
     * @param {string} o.userId
     * @param {Function} [o.onChange] appelé à chaque changement (progression ou état de synchro)
     * @param {Function} [o.log]
     */
    function create(o) {
        const api = o.api || null;
        const userId = o.userId || "local";
        const storage = o.storage || root.localStorage;
        const key = (o.key || "bt.sync.v1") + ":" + userId;
        const onChange = o.onChange || (() => {});
        const log = o.log || (() => {});
        const ops = api ? playlistOps(api) : null;

        const saved = read();
        const ids = new Set(saved.ids || []);
        let pending = Array.isArray(saved.pending) ? saved.pending : []; // [{op:"add"|"del", id}]
        let playlistId = saved.playlistId || null;
        let localLast = saved.last || null;
        let remoteLast = null;
        let state = api ? "loading" : "local";
        let lastError = "";
        let flushing = null;
        let flushTimer = 0;
        let retryTimer = 0;
        let retryDelay = 0;
        let lastTimer = 0;
        let remoteLoaded = false;
        let readyResolve;
        const ready = new Promise(r => { readyResolve = r; });
        if (!api) readyResolve();
        else setTimeout(() => readyResolve(), 10000); // Spotify trop lent : on continue avec la copie locale

        function read() {
            try { return JSON.parse(storage.getItem(key)) || {}; } catch { return {}; }
        }
        function persist() {
            try {
                storage.setItem(key, JSON.stringify({ playlistId, ids: [...ids], pending, last: localLast, at: Date.now() }));
            } catch (e) { log("sauvegarde locale impossible : " + e.message); }
        }
        function changed() { try { onChange(); } catch (e) { log("onChange : " + e.message); } }
        function setState(s, err = "") {
            state = s;
            lastError = err;
            changed();
        }
        function description() {
            return `${TAG}${localLast ? ` [BT-LAST ${localLast}]` : ""} ${TEXT}`;
        }

        function scheduleRetry() {
            clearTimeout(retryTimer);
            retryDelay = Math.min(300000, Math.max(10000, retryDelay * 2));
            retryTimer = setTimeout(() => { remoteLoaded ? flush() : refresh(); }, retryDelay);
        }
        function failed(e, what) {
            const status = e?.status;
            log(`${what} : ${status ?? ""} ${e?.message || e}`);
            if (status === 401 || status === 403) setState("scope", e.message);
            else setState("offline", e?.message || String(e));
            scheduleRetry();
        }

        async function findExisting() {
            let url = "/me/playlists?limit=50";
            while (url) {
                const page = await api("GET", url);
                const hit = (page?.items || []).find(p => p && isMastered(p) && ownerOf(p) === userId);
                if (hit) return hit;
                url = page?.next || null;
            }
            return null;
        }

        /** Relit la sauvegarde sur Spotify : Spotify fait foi, plus ce qui attend d'être envoyé. */
        async function refresh() {
            if (!api) return;
            try {
                if (!playlistId) {
                    const p = await findExisting();
                    if (p) { playlistId = p.id; takeLast(p); }
                }
                if (playlistId) {
                    let remote;
                    try {
                        remote = await ops.readIds(playlistId);
                    } catch (e) {
                        if (e.status !== 404) throw e;
                        // Playlist supprimée : on la recréera avec la copie de l'appareil.
                        log("playlist de sauvegarde introuvable, elle sera recréée");
                        playlistId = null;
                        requeueAll();
                        remote = null;
                    }
                    if (remote) {
                        const next = new Set(remote);
                        // Ce qui est déjà fait côté Spotify n'est plus à envoyer (évite les doublons).
                        pending = pending.filter(p => (p.op === "add" ? !next.has(p.id) : next.has(p.id)));
                        for (const p of pending) p.op === "add" ? next.add(p.id) : next.delete(p.id);
                        ids.clear();
                        for (const id of next) ids.add(id);
                    }
                }
                remoteLoaded = true;
                retryDelay = 0;
                persist();
                setState(pending.length ? "pending" : "synced");
                readyResolve();
                if (pending.length) flush();
            } catch (e) {
                readyResolve(); // on continue avec la copie de l'appareil
                failed(e, "lecture de la sauvegarde");
            }
        }

        function requeueAll() {
            pending = [...ids].filter(id => ID_RE.test(id)).map(id => ({ op: "add", id }));
        }

        function takeLast(p) {
            const m = decode(p?.description).match(LAST_RE);
            if (m) remoteLast = m[1];
        }

        /** Envoie la file d'attente à Spotify (une seule exécution à la fois). */
        function flush() {
            if (!api) return Promise.resolve();
            clearTimeout(flushTimer);
            if (flushing) return flushing;
            flushing = (async () => {
                clearTimeout(retryTimer);
                try {
                    while (pending.length) {
                        setState("pending");
                        if (!playlistId) {
                            const existing = await findExisting();
                            if (existing) {
                                // Une sauvegarde existe déjà (créée par l'autre appareil) : on la relit d'abord.
                                playlistId = existing.id;
                                takeLast(existing);
                                persist();
                                flushing = null;
                                await refresh();
                                return;
                            }
                            const p = await ops.create(NAME, description());
                            playlistId = p.id;
                            log("playlist de sauvegarde créée");
                            persist();
                        }
                        const op = pending[0].op;
                        const batch = [];
                        for (const p of pending) {
                            if (p.op !== op || batch.length >= BATCH) break;
                            batch.push(p);
                        }
                        const uris = batch.map(p => trackUri(p.id));
                        try {
                            if (op === "add") await ops.add(playlistId, uris);
                            else await ops.remove(playlistId, uris);
                            pending.splice(0, batch.length);
                        } catch (e) {
                            if (e.status === 404) {
                                log("playlist de sauvegarde disparue : recréation");
                                playlistId = null;
                                requeueAll();
                                persist();
                                continue;
                            }
                            if (e.status === 400) {
                                // Requête refusée : on isole le(s) morceau(x) en cause au lieu de tout bloquer.
                                if (batch.length > 1) {
                                    for (const p of batch) {
                                        try {
                                            if (op === "add") await ops.add(playlistId, [trackUri(p.id)]);
                                            else await ops.remove(playlistId, [trackUri(p.id)]);
                                        } catch (e2) {
                                            if (e2.status !== 400) throw e2;
                                            log(`${op} refusé pour ${p.id}, ignoré`);
                                        }
                                        pending.splice(pending.indexOf(p), 1);
                                        persist();
                                    }
                                } else {
                                    log(`${op} refusé pour ${batch[0].id}, ignoré`);
                                    pending.shift();
                                }
                                persist();
                                continue;
                            }
                            throw e;
                        }
                        persist();
                    }
                    retryDelay = 0;
                    setState("synced");
                } catch (e) {
                    failed(e, "envoi de la sauvegarde");
                } finally {
                    flushing = null;
                }
            })();
            return flushing;
        }

        function soon() {
            clearTimeout(flushTimer);
            flushTimer = setTimeout(flush, 800);
        }

        /** Marque un morceau comme maîtrisé. true si c'est nouveau. */
        function add(id) {
            if (!id || ids.has(id)) return false;
            ids.add(id);
            const i = pending.findIndex(p => p.id === id && p.op === "del");
            if (i >= 0) pending.splice(i, 1);            // retrait pas encore envoyé : on l'annule
            else if (api && ID_RE.test(id)) pending.push({ op: "add", id });
            persist();
            if (api) { if (state === "synced") state = "pending"; soon(); }
            changed();
            return true;
        }

        /** Remet des morceaux « à trouver » (action explicite de l'utilisateur). */
        function removeMany(list) {
            let n = 0;
            for (const id of list) {
                if (!ids.has(id)) continue;
                ids.delete(id);
                n++;
                const i = pending.findIndex(p => p.id === id && p.op === "add");
                if (i >= 0) pending.splice(i, 1);        // ajout pas encore envoyé : on l'annule
                else if (api && ID_RE.test(id)) pending.push({ op: "del", id });
            }
            if (!n) return 0;
            persist();
            if (api) { if (state === "synced") state = "pending"; soon(); }
            changed();
            return n;
        }

        /** Mémorise la dernière playlist jouée (pour la reprendre sur l'autre appareil). */
        function setLast(sourceId) {
            if (!sourceId) return;
            const same = sourceId === (remoteLast || localLast);
            localLast = sourceId;
            remoteLast = sourceId;
            persist();
            if (same || !api || !playlistId) return;
            clearTimeout(lastTimer);
            lastTimer = setTimeout(() => {
                ops.update(playlistId, { description: description() }).catch(e => log("description : " + (e.status ?? "") + " " + e.message));
            }, 1500);
        }

        /**
         * À appeler une fois connecté, avec la liste brute de /me/playlists si on l'a déjà
         * (évite une requête). Ne lève jamais d'erreur.
         */
        function start(playlists) {
            if (!api) return ready;
            if (Array.isArray(playlists)) {
                const mine = playlists.filter(p => p && isMastered(p) && ownerOf(p) === userId);
                const p = mine.find(x => x.id === playlistId) || mine[0];
                if (p) { playlistId = p.id; takeLast(p); }
                else if (playlistId && playlists.length) {
                    // L'id mémorisé n'est plus dans la liste : la playlist a été supprimée.
                    playlistId = null;
                    if (ids.size) requeueAll();
                }
            }
            refresh();
            if (root.addEventListener) {
                root.addEventListener("online", () => (remoteLoaded ? flush() : refresh()));
            }
            if (root.document?.addEventListener) {
                root.document.addEventListener("visibilitychange", () => {
                    if (root.document.visibilityState === "visible" && (pending.length || state === "offline")) {
                        remoteLoaded ? flush() : refresh();
                    }
                });
            }
            return ready;
        }

        return {
            ids,                                   // Set vivant (ne pas modifier directement)
            ready,                                 // résolu après la 1re lecture (réussie ou non)
            has: id => ids.has(id),
            add,
            removeMany,
            setLast,
            getLast: () => remoteLast || localLast,
            start,
            refresh,
            flush,
            status: () => ({ state, pending: pending.length, error: lastError, playlistId, count: ids.size }),
        };
    }

    root.BTSync = { create, isMastered, mixSources, mixDescription, playlistOps, decode, NAME, ID_RE };
})(typeof window !== "undefined" ? window : globalThis);
