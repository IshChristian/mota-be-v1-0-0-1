#!/usr/bin/env node
// Opens a MOTA daily backup (the .enc file from the 08:00 email).
//
//   BACKUP_PASSPHRASE='…' node scripts/restoreBackup.js mota-backup-2026-11-29.enc --out backup.ndjson
//       decrypts to readable NDJSON (one line per record, Extended JSON)
//   BACKUP_PASSPHRASE='…' node scripts/restoreBackup.js mota-backup-2026-11-29.part1of2.enc mota-backup-2026-11-29.part2of2.enc --out backup.ndjson
//       a backup split across several emails: give every part, in order
//   BACKUP_PASSPHRASE='…' node scripts/restoreBackup.js <file(s)> --restore --uri 'mongodb://…/mota_restore'
//       loads it into a database. Refuses collections that already hold data unless --drop is given.
//       Restore into a NEW database first and check it; never point --drop at production by accident.
const fs = require("fs");
const zlib = require("zlib");
const mongoose = require("mongoose");
const { decrypt, parseBackup } = require("../services/backupService");

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const files = args.filter((a, i) => !a.startsWith("--") && !["--out", "--uri"].includes(args[i - 1]));

const fail = (message) => { console.error(message); process.exit(1); };

(async () => {
    if (!files.length) fail("Give the backup file(s). See the top of scripts/restoreBackup.js.");
    const secret = process.env.BACKUP_PASSPHRASE;
    if (!secret) fail("Set BACKUP_PASSPHRASE to the passphrase the server uses.");
    const ordered = [...files].sort((a, b) => (Number(a.match(/part(\d+)of/)?.[1]) || 0) - (Number(b.match(/part(\d+)of/)?.[1]) || 0));
    const expected = Number(ordered[0].match(/of(\d+)\.enc$/)?.[1] || 1);
    if (ordered.length !== expected) fail(`This backup has ${expected} parts; ${ordered.length} given.`);

    const ndjson = zlib.gunzipSync(decrypt(Buffer.concat(ordered.map((f) => fs.readFileSync(f))), secret));
    const { header, collections } = parseBackup(ndjson);
    console.log(`Backup of "${header.database}" made ${header.createdAt}`);
    for (const [name, docs] of Object.entries(collections)) console.log(`  ${name}: ${docs.length}`);

    const out = value("--out");
    if (out) { fs.writeFileSync(out, ndjson); console.log(`Written to ${out}`); }

    if (flag("--restore")) {
        const uri = value("--uri");
        if (!uri) fail("--restore needs --uri <mongodb connection string>.");
        const conn = await mongoose.createConnection(uri).asPromise();
        try {
            for (const [name, docs] of Object.entries(collections)) {
                const col = conn.db.collection(name);
                const existing = await col.estimatedDocumentCount();
                if (existing && !flag("--drop")) fail(`"${name}" already has ${existing} records. Use an empty database, or add --drop.`);
                if (existing) await col.deleteMany({});
                for (let i = 0; i < docs.length; i += 1000) await col.insertMany(docs.slice(i, i + 1000), { ordered: false });
                console.log(`  restored ${name}: ${docs.length}`);
            }
        } finally { await conn.close(); }
        console.log("Restore finished. Indexes are rebuilt by the app when it starts.");
    }
    if (!out && !flag("--restore")) console.log("Nothing written: add --out <file> and/or --restore --uri <…>.");
})().catch((error) => fail(error.message));
