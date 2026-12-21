/*
 * migrate-memos.js  (v2)  —  move memos to the new, de-duplicated database layout
 *
 * NEW LAYOUT
 *   memo_bodies/{id}             shared memo content, stored ONCE
 *   memo_sent/{sender}/{id}      per-person record: only what differs from the body ({ __body:true, status:..., __del:[..] })
 *   memo_received/{user}/{id}    (same)
 *   memo_refs/{id}/{s_|r_}{uid}  who still points at a body
 *   memo_meta/legacyRemoved      true after the old nodes have been deleted
 *
 * OLD LAYOUT (what is being replaced)
 *   sent_memos/{sender}/{id}, received_memos/{user}/{id}   full copy of the memo per person
 *   (after the first version of this script these may already be "compact" records pointing at memo_bodies)
 *
 * The server (server.js) reads/writes the NEW nodes and falls back to the OLD ones for anything not copied yet,
 * so the website keeps working at every step below.
 *
 * STEPS
 *   1. Deploy the new server.js first.
 *   2. Open the website, log in as ADMIN, open DevTools > Console, paste this whole file, press Enter.
 *   3. Run, one at a time:
 *        await memoMigration.scan()       // read-only report
 *        await memoMigration.run()        // COPY old -> new (never touches the old nodes, never overwrites new data)
 *        await memoMigration.verify()     // checks every old record exists in the new nodes and is intact
 *        // ...use the website for a while and check it...
 *        await memoMigration.deleteOld()  // downloads a backup, then DELETES the old sent_memos / received_memos
 *      Roll back (restores the old nodes from a backup file you downloaded, removes the new nodes):
 *        await memoMigration.restore()    // opens a file picker; choose the memos-backup-*.json file
 *
 * SAFETY
 *   - scan/run/verify never delete anything.  run() only creates records that do not exist yet in the new nodes.
 *   - deleteOld() refuses to run unless verify() passes, downloads a backup first and needs you to type DELETE.
 *   - It refuses to run if the server is too old or points at a different database than this page.
 *   - Safe to repeat run() (already-copied records are skipped).  Best done when few people are using the system.
 */
(function (root) {
  'use strict'

  const OLD = { sent_memos: 'memo_sent', received_memos: 'memo_received' }   // old node -> new node
  const NEW_ROOTS = Object.values(OLD)

  // ───────────── pure helpers (same semantics as the server layer) ─────────────
  function fbNormalize(v) {
    if (v === null || v === undefined) return undefined
    if (Array.isArray(v)) {
      if (v.length === 0) return undefined
      const arr = v.map(x => { const n = fbNormalize(x); return n === undefined ? null : n })
      return arr.every(x => x === null) ? undefined : arr
    }
    if (typeof v === 'object') {
      const out = {}
      for (const k of Object.keys(v)) {
        const n = fbNormalize(v[k])
        if (n !== undefined) out[k] = n
      }
      return Object.keys(out).length ? out : undefined
    }
    return v
  }
  function stable(v) {
    if (v === undefined) return 'undefined'
    if (v === null || typeof v !== 'object') return JSON.stringify(v)
    if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']'
    return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}'
  }
  const clone = v => (v === undefined ? v : JSON.parse(JSON.stringify(v)))
  const size = v => (v === undefined ? 0 : JSON.stringify(v).length)
  const isNorm = rec => !!(rec && typeof rec === 'object' && rec.__body)
  const refKey = (rootName, uid) => (rootName === 'sent_memos' ? 's_' : 'r_') + uid

  function compactAgainst(full, body) {
    const clean = fbNormalize(full) || {}
    const rec = { __body: true }
    for (const k of Object.keys(clean)) if (stable(clean[k]) !== stable(body[k])) rec[k] = clean[k]
    const dels = Object.keys(body).filter(k => !(k in clean))
    if (dels.length) rec.__del = dels
    return rec
  }
  function expand(rec, body) {
    if (!isNorm(rec)) return rec
    const { __body, __del, ...over } = rec
    const out = { ...clone(body || {}), ...over }
    const dels = Array.isArray(__del) ? __del : (__del && typeof __del === 'object' ? Object.values(__del) : [])
    for (const k of dels) delete out[k]
    return out
  }
  const sameMemo = (a, ba, b, bb) => stable(fbNormalize(expand(a, ba)) || {}) === stable(fbNormalize(expand(b, bb)) || {})

  // ───────────── planning (no I/O) ─────────────
  function collectCopies(sent, rcv) {
    const byId = new Map()
    const add = (rootName, tree) => {
      for (const uid of Object.keys(tree || {})) {
        const m = tree[uid]
        if (!m || typeof m !== 'object') continue
        for (const id of Object.keys(m)) {
          if (!byId.has(id)) byId.set(id, [])
          byId.get(id).push({ root: rootName, uid, id, rec: m[id], path: `${rootName}/${uid}/${id}`, newPath: `${OLD[rootName]}/${uid}/${id}` })
        }
      }
    }
    add('sent_memos', sent)
    add('received_memos', rcv)
    return byId
  }

  function pickBody(raws) {
    const cands = raws.length <= 40 ? raws : raws.filter(c => c.root === 'sent_memos').slice(0, 1).concat(raws[0])
    let best = null
    for (const c of cands) {
      const body = fbNormalize(c.rec) || {}
      let cost = size(body)
      for (const o of raws) cost += size(compactAgainst(o.rec, body))
      if (!best || cost < best.cost) best = { body, cost }
    }
    return best.body
  }

  // old trees -> what to write into the new nodes
  function plan(oldSent, oldRcv, bodies) {
    bodies = bodies || {}
    const groups = []
    const stats = { memos: 0, records: 0, compacted: 0, copiedAsIs: 0, rawKept: 0, missingBody: [], beforeBytes: 0, afterBytes: 0 }
    for (const [id, copies] of collectCopies(oldSent, oldRcv)) {
      const valid = copies.filter(c => c.rec && typeof c.rec === 'object')
      if (!valid.length) continue
      const raws = valid.filter(c => !isNorm(c.rec))
      const norms = valid.filter(c => isNorm(c.rec))
      const body = bodies[id] || (raws.length >= 2 ? pickBody(raws) : null)
      const items = []
      for (const c of norms) {
        if (!bodies[id]) { stats.missingBody.push(c.path); continue }          // cannot copy safely; will show in verify
        items.push({ ...c, target: c.rec, kind: 'copy' })
      }
      for (const c of raws) {
        if (body) {
          const compact = compactAgainst(c.rec, body)
          if (sameMemo(compact, body, c.rec, null)) { items.push({ ...c, target: compact, kind: 'compact' }); continue }
        }
        items.push({ ...c, target: c.rec, kind: 'raw' })
      }
      for (const it of items) {
        stats.records++
        stats.beforeBytes += size(it.rec)
        stats.afterBytes += size(it.target)
        if (it.kind === 'compact') stats.compacted++; else if (it.kind === 'copy') stats.copiedAsIs++; else stats.rawKept++
      }
      if (!bodies[id] && body && items.some(i => i.kind === 'compact')) stats.afterBytes += size(body)
      stats.memos++
      groups.push({ id, body, newBody: !bodies[id] && !!body && items.some(i => i.kind === 'compact'), items })
    }
    return { groups, stats }
  }

  // ───────────── engine (all I/O goes through `io`) ─────────────
  // io: readTree(path) -> value|null            ensureBody(id, body) -> stored body (creates if absent)
  //     setRefs(id, keys[])                      createIfAbsent(path, value) -> boolean (true = created)
  //     setValue(path, value|null)               removeTree(path)
  //     download(name, obj) / confirm(msg) / promptText(msg) / pickJsonFile()    (browser only)
  //     checkServer()                            throws if unsafe to run
  function createMemoMigration(io, log) {
    log = log || console.log
    const kb = n => (n / 1024).toFixed(1) + ' KB'

    async function loadOld() {
      const [sent, rcv, bodies] = await Promise.all([io.readTree('sent_memos'), io.readTree('received_memos'), io.readTree('memo_bodies')])
      return { sent: sent || {}, rcv: rcv || {}, bodies: bodies || {} }
    }
    async function loadNew() {
      const [sent, rcv] = await Promise.all([io.readTree('memo_sent'), io.readTree('memo_received')])
      return { sent: sent || {}, rcv: rcv || {} }
    }
    async function pool(items, n, fn) {
      let i = 0
      await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
        while (i < items.length) { const it = items[i++]; await fn(it) }
      }))
    }
    const count = tree => Object.values(tree || {}).reduce((n, m) => n + (m && typeof m === 'object' ? Object.keys(m).length : 0), 0)

    async function scan() {
      const old = await loadOld(), nw = await loadNew()
      const p = plan(old.sent, old.rcv, old.bodies)
      const oldCount = count(old.sent) + count(old.rcv), newCount = count(nw.sent) + count(nw.rcv)
      log(`OLD nodes (sent_memos + received_memos): ${oldCount} records, ${kb(JSON.stringify(old.sent).length + JSON.stringify(old.rcv).length)}`)
      log(`NEW nodes (memo_sent + memo_received)  : ${newCount} records, ${kb(JSON.stringify(nw.sent).length + JSON.stringify(nw.rcv).length)}`)
      log(`memo_bodies: ${Object.keys(old.bodies).length}`)
      log(`run() would copy ${p.stats.records} records (${p.stats.compacted} newly compacted, ${p.stats.copiedAsIs} already compact, ${p.stats.rawKept} single-copy kept as is)`)
      log(`  size of those records: ${kb(p.stats.beforeBytes)} (original) -> ${kb(p.stats.afterBytes)} after`)
      if (p.stats.missingBody.length) log(`  WARNING: ${p.stats.missingBody.length} compact records have no body and cannot be copied`, p.stats.missingBody.slice(0, 5))
      return { oldRecords: oldCount, newRecords: newCount, toCopy: p.stats.records, missingBody: p.stats.missingBody }
    }

    async function run(opts) {
      opts = opts || {}
      if (io.checkServer) await io.checkServer()
      const old = await loadOld()
      const p = plan(old.sent, old.rcv, old.bodies)
      log(`Plan: copy ${p.stats.records} records of ${p.stats.memos} memos into memo_sent / memo_received`)
      if (p.stats.records === 0) { log('Nothing to copy.'); return { created: 0 } }
      if (opts.backup === true && io.download) io.download(`memos-backup-${new Date().toISOString().replace(/[:.]/g, '-')}.json`, { sent_memos: old.sent, received_memos: old.rcv, memo_bodies: old.bodies, memo_refs: await io.readTree('memo_refs') })
      if (opts.confirm !== false && io.confirm && !io.confirm(`Copy ${p.stats.records} records to the new nodes? (the old nodes are not touched)`)) { log('Cancelled.'); return { created: 0, cancelled: true } }

      const res = { created: 0, alreadyInNew: 0, errors: [] }
      let done = 0
      await pool(p.groups, opts.concurrency || 6, async g => {
        try {
          let items = g.items
          if (g.newBody) {
            // create the body if absent, then re-diff against what is actually stored
            const stored = await io.ensureBody(g.id, g.body)
            items = items.map(it => {
              if (it.kind !== 'compact') return it
              const compact = compactAgainst(it.rec, stored)
              return sameMemo(compact, stored, it.rec, null) ? { ...it, target: compact } : { ...it, target: it.rec, kind: 'raw' }
            })
          }
          const refs = items.filter(i => i.kind !== 'raw').map(i => refKey(i.root, i.uid))
          if (refs.length) await io.setRefs(g.id, refs)
          for (const it of items) {
            if (await io.createIfAbsent(it.newPath, it.target)) res.created++; else res.alreadyInNew++
          }
        } catch (e) { res.errors.push({ id: g.id, error: String(e && e.message || e) }) }
        if (++done % 25 === 0) log(`  ... ${done}/${p.groups.length}`)
      })
      log(`Done. created: ${res.created}, already in new nodes (skipped): ${res.alreadyInNew}, errors: ${res.errors.length}`)
      if (res.errors.length) log('Errors:', res.errors.slice(0, 5))
      log('Next: await memoMigration.verify()')
      return res
    }

    async function verify() {
      const old = await loadOld(), nw = await loadNew()
      const refs = (await io.readTree('memo_refs')) || {}
      const problems = { notCopied: [], changedSince: [], missingBody: [], missingRef: [], orphanBodies: [] }
      for (const [id, copies] of collectCopies(old.sent, old.rcv)) {
        for (const c of copies) {
          const target = (OLD[c.root] === 'memo_sent' ? nw.sent : nw.rcv)[c.uid]?.[id]
          if (target === undefined) { problems.notCopied.push(c.path); continue }
          const bOld = old.bodies[id]
          if (isNorm(c.rec) && !bOld) continue   // already reported as missing body below
          if (!sameMemo(target, old.bodies[id], c.rec, bOld)) problems.changedSince.push(c.path)
        }
      }
      let normalized = 0, raw = 0
      const usedIds = new Set()
      for (const [id, copies] of collectCopies(nw.sent, nw.rcv)) {
        for (const c of copies) {
          if (!isNorm(c.rec)) { raw++; continue }
          normalized++; usedIds.add(id)
          if (!old.bodies[id]) problems.missingBody.push(c.newPath)
          if (!(refs[id] && refs[id][refKey(c.root, c.uid)])) problems.missingRef.push(c.newPath)
        }
      }
      for (const id of Object.keys(old.bodies)) {
        // a body is only orphaned when neither the new nor the old nodes use it
        if (!usedIds.has(id) && !collectCopies(old.sent, old.rcv).has(id)) problems.orphanBodies.push(id)
      }
      log(`Old records: ${count(old.sent) + count(old.rcv)} | new records: ${count(nw.sent) + count(nw.rcv)} (${normalized} compact, ${raw} full)`)
      log('not copied yet:', problems.notCopied.length, '| missing bodies:', problems.missingBody.length, '| missing refs:', problems.missingRef.length,
        '| orphan bodies:', problems.orphanBodies.length, '| changed since copy (normal if edited/acknowledged after the switch):', problems.changedSince.length)
      if (problems.notCopied.length) log('Not copied (run() again):', problems.notCopied.slice(0, 5))
      const ok = !problems.notCopied.length && !problems.missingBody.length && !problems.missingRef.length
      log(ok ? 'OK: everything in the old nodes exists in the new nodes. You can use deleteOld() when ready.' : 'NOT OK: fix the items above (usually: run() again) before deleteOld().')
      return { ok, problems, oldRecords: count(old.sent) + count(old.rcv), newRecords: count(nw.sent) + count(nw.rcv) }
    }

    async function deleteOld(opts) {
      opts = opts || {}
      if (io.checkServer) await io.checkServer()
      const v = await verify()
      if (!v.ok) { log('Refusing to delete: verify() did not pass.'); return { deleted: false, reason: 'verify failed' } }
      if (v.oldRecords === 0) { log('The old nodes are already empty.'); await io.setValue('memo_meta/legacyRemoved', true); return { deleted: false, reason: 'already empty' } }
      if (opts.backup !== false && io.download) {
        const old = await loadOld()
        io.download(`memos-backup-before-delete-${new Date().toISOString().replace(/[:.]/g, '-')}.json`, { sent_memos: old.sent, received_memos: old.rcv, memo_bodies: old.bodies, memo_refs: await io.readTree('memo_refs') })
        log('Backup of the old nodes downloaded. Keep that file.')
      }
      if (opts.confirm !== false && io.promptText) {
        const typed = io.promptText(`This permanently deletes the OLD nodes sent_memos and received_memos (${v.oldRecords} records).\nThe data now lives in memo_sent / memo_received / memo_bodies.\nType DELETE to continue.`)
        if (typed !== 'DELETE') { log('Cancelled (nothing deleted).'); return { deleted: false, cancelled: true } }
      }
      await io.removeTree('sent_memos')
      await io.removeTree('received_memos')
      await io.setValue('memo_meta/legacyRemoved', true)
      log('Deleted sent_memos and received_memos. The server stops reading them within ~30 seconds.')
      return { deleted: true, records: v.oldRecords }
    }

    // Roll back: put the old nodes back from a backup file and remove everything new
    async function restore(backup, opts) {
      opts = opts || {}
      if (!backup && io.pickJsonFile) backup = await io.pickJsonFile()
      if (!backup) { log('No backup selected.'); return { restored: false } }
      if (!backup.sent_memos && !backup.received_memos) { log('That file does not look like a memos backup (no sent_memos / received_memos).'); return { restored: false } }
      if (opts.confirm !== false && io.promptText) {
        const typed = io.promptText('Restore the old sent_memos / received_memos from the backup and REMOVE memo_sent, memo_received and memo_meta?\nAnything created or changed after the backup was taken is lost.\nType RESTORE to continue.')
        if (typed !== 'RESTORE') { log('Cancelled.'); return { restored: false, cancelled: true } }
      }
      await io.setValue('sent_memos', backup.sent_memos || null)
      await io.setValue('received_memos', backup.received_memos || null)
      await io.setValue('memo_bodies', backup.memo_bodies && Object.keys(backup.memo_bodies).length ? backup.memo_bodies : null)
      await io.setValue('memo_refs', backup.memo_refs || null)
      for (const r of NEW_ROOTS) await io.removeTree(r)
      await io.removeTree('memo_meta/legacyRemoved')
      log('Restored. The old nodes are back and the new nodes were removed.')
      return { restored: true }
    }

    return { scan, run, verify, deleteOld, restore, _plan: plan }
  }

  // ───────────── browser I/O (Firebase compat SDK, db.ref) ─────────────
  function createBrowserIO(db) {
    const ref = p => db.ref(p)
    const primed = async (path, fn) => {       // keep a listener so the transaction's first run sees the real server value
      const r = ref(path)
      const handler = r.on('value', () => {})
      try { await r.once('value'); return await fn(r) } finally { r.off('value', handler) }
    }
    return {
      async readTree(path) { return (await ref(path).once('value')).val() },
      async ensureBody(id, body) {
        const r = ref(`memo_bodies/${id}`)
        await r.transaction(cur => (cur ? undefined : body), undefined, false)   // create only if absent
        return (await r.once('value')).val()
      },
      async setRefs(id, keys) {
        const upd = {}
        for (const k of keys) upd[`memo_refs/${id}/${k}`] = true
        await db.ref().update(upd)
      },
      createIfAbsent: (path, value) => primed(path, async r => {
        const res = await r.transaction(cur => (cur === null ? value : undefined), undefined, false)
        return !!res.committed
      }),
      async setValue(path, value) { if (value === null || value === undefined) await ref(path).remove(); else await ref(path).set(value) },
      async removeTree(path) { await ref(path).remove() },
      download(name, obj) {
        const blob = new Blob([JSON.stringify(obj)], { type: 'application/json' })
        const a = document.createElement('a')
        a.href = URL.createObjectURL(blob); a.download = name
        document.body.appendChild(a); a.click(); a.remove()
      },
      confirm: msg => root.confirm(msg),
      promptText: msg => root.prompt(msg),
      pickJsonFile() {
        return new Promise(resolve => {
          const input = document.createElement('input')
          input.type = 'file'; input.accept = '.json,application/json'
          input.onchange = () => {
            const f = input.files && input.files[0]
            if (!f) return resolve(null)
            const fr = new FileReader()
            fr.onload = () => { try { resolve(JSON.parse(fr.result)) } catch (e) { console.error('Invalid JSON file', e); resolve(null) } }
            fr.readAsText(f)
          }
          input.click()
        })
      },
      async checkServer() {
        const token = (typeof root.authToken !== 'undefined' ? root.authToken : null) || (typeof authToken !== 'undefined' ? authToken : null)
        let st
        try {
          const res = await fetch('/api/memo-normalization/status', { headers: { Authorization: `Bearer ${token}` } })
          if (!res.ok) throw new Error('HTTP ' + res.status)
          st = await res.json()
        } catch (e) {
          throw new Error('Server does not support the new memo layout yet (deploy the new server.js and log in as admin): ' + e.message)
        }
        if (!st.supported || (st.version || 0) < 2) throw new Error('Server is too old: deploy the latest server.js first (needs memo layout version 2).')
        const host = u => String(u || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '')
        const mine = db.app.options.databaseURL
        if (host(st.databaseURL) !== host(mine)) {
          throw new Error(`This page uses database ${host(mine)} but the server uses ${host(st.databaseURL)}. Aborting.`)
        }
      }
    }
  }

  // ───────────── exports ─────────────
  const api = { createMemoMigration, plan, compactAgainst, expand, fbNormalize, stable }
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  if (typeof window !== 'undefined') {
    let db = null
    try { db = (typeof database !== 'undefined') ? database : firebase.database() } catch (e) { db = null }
    if (!db) { console.error('Firebase database not found on this page. Open the website (logged in as admin) and paste again.'); return }
    root.memoMigration = createMemoMigration(createBrowserIO(db))
    console.log('memoMigration ready. Run in order:  await memoMigration.scan()  ->  await memoMigration.run()  ->  await memoMigration.verify()  ->  await memoMigration.deleteOld()')
  }
})(typeof window !== 'undefined' ? window : globalThis)
