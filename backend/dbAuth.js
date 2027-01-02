// WhatsApp login ko Postgres me save karta hai (DATABASE_URL set ho tab).
const { Pool } = require("pg");
const { initAuthCreds, BufferJSON, proto } = require("baileys");

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3, connectionTimeoutMillis: 20000 });
pool.on("error", (e) => console.error("DB POOL ERROR:", e.message));

let ready = null;
let chain = Promise.resolve(); // saare kaam line se, taaki delete aur save aapas me na takrayein

function query(sql, params) {
  const run = async () => {
    if (!ready) {
      ready = pool
        .query("CREATE TABLE IF NOT EXISTS wa_auth (device text, type text, id text, data text NOT NULL, PRIMARY KEY (device, type, id))")
        .catch((e) => { ready = null; throw e; });
    }
    await ready;
    return pool.query(sql, params);
  };
  const result = chain.then(run);
  chain = result.catch(() => {});
  return result;
}

const parse = (type, text) => {
  const value = JSON.parse(text, BufferJSON.reviver);
  return type === "app-state-sync-key" ? proto.Message.AppStateSyncKeyData.fromObject(value) : value;
};

const write = (device, type, id, value) =>
  query(
    "INSERT INTO wa_auth (device, type, id, data) VALUES ($1,$2,$3,$4) ON CONFLICT (device, type, id) DO UPDATE SET data = EXCLUDED.data",
    [device, type, id, JSON.stringify(value, BufferJSON.replacer)]
  );

async function useDbAuthState(device) {
  const saved = await query("SELECT data FROM wa_auth WHERE device=$1 AND type='creds'", [device]);
  const creds = saved.rows[0] ? parse("creds", saved.rows[0].data) : initAuthCreds();

  const all = async (type) =>
    (await query("SELECT id, data FROM wa_auth WHERE device=$1 AND type=$2", [device, type])).rows;

  const keys = {
    async get(type, ids) {
      const found = await query("SELECT id, data FROM wa_auth WHERE device=$1 AND type=$2 AND id = ANY($3::text[])", [device, type, ids]);
      return Object.fromEntries(found.rows.map((r) => [r.id, parse(type, r.data)]));
    },
    async set(data) {
      for (const type in data) {
        for (const id in data[type]) {
          const value = data[type][id];
          if (value) await write(device, type, id, value);
          else await query("DELETE FROM wa_auth WHERE device=$1 AND type=$2 AND id=$3", [device, type, id]);
        }
      }
    },
    async clear() {
      await query("DELETE FROM wa_auth WHERE device=$1 AND type <> 'creds'", [device]);
    },
    async *list(type) {
      for (const r of await all(type)) yield [r.id, parse(type, r.data)];
    },
    async *listIds(type) {
      for (const r of await all(type)) yield r.id;
    },
  };

  return { state: { creds, keys }, saveCreds: () => write(device, "creds", "", creds) };
}

// sirf wahi devices jinka QR scan ho chuka hai
async function listDbDevices() {
  const found = await query("SELECT device, data FROM wa_auth WHERE type='creds'");
  return found.rows.filter((r) => parse("creds", r.data).me).map((r) => r.device);
}

const deleteDbDevice = (device) => query("DELETE FROM wa_auth WHERE device=$1", [device]);
const flush = () => chain;

module.exports = { useDbAuthState, listDbDevices, deleteDbDevice, flush };