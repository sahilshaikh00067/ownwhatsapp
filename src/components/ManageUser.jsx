import React, { useCallback, useEffect, useState } from "react";

/* Route: /wapppayment  –  Add User + Manage User */

const API = "https://ownwhatsapp-backend-django.onrender.com/api";

function getMe() {
  try {
    return JSON.parse(sessionStorage.getItem("user")) || {};
  } catch {
    return {};
  }
}

async function call(path, body) {
  const res = await fetch(
    `${API}/${path}`,
    body && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
  );
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) throw new Error(data?.message || `Server error (${res.status})`);
  if (data.status === "failed" || data.status === "error") throw new Error(data.message || "Kaam nahi hua");
  return data;
}

const EMPTY = { username: "", password: "", role: "user" };

export default function WappPayment() {
  const me = getMe();
  const isAdmin = String(me.role || "").toLowerCase() === "admin";

  const [tab, setTab] = useState("add");
  const [form, setForm] = useState(EMPTY);
  const [users, setUsers] = useState([]);
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState(null);
  const [edit, setEdit] = useState(null);
  const [toDelete, setToDelete] = useState(null);

  const loadUsers = useCallback(async () => {
    setLoading(true);
    try {
      const data = await call(`get-users/?user_id=${me.id}`);
      setUsers(Array.isArray(data) ? data : []);
    } catch (err) {
      setNote({ ok: false, text: err.message });
    } finally {
      setLoading(false);
    }
  }, [me.id]);

  useEffect(() => {
    if (tab === "manage") loadUsers();
  }, [tab, loadUsers]);

  // har action ke liye ek hi jagah: busy, message, list refresh
  const run = async (task, success) => {
    setBusy(true);
    setNote(null);
    try {
      await task();
      setNote({ ok: true, text: success });
      return true;
    } catch (err) {
      setNote({ ok: false, text: err.message });
      return false;
    } finally {
      setBusy(false);
    }
  };

  const addUser = async (e) => {
    e.preventDefault();
    const username = form.username.trim().toLowerCase();
    const password = form.password.trim();
    if (username.length < 3 || password.length < 3) {
      setNote({ ok: false, text: "Username aur password kam se kam 3 akshar ke hone chahiye" });
      return;
    }
    const ok = await run(
      () => call("create-user/", { username, password, role: form.role, parent: me.username }),
      `User "${username}" ban gaya`
    );
    if (ok) setForm(EMPTY);
  };

  const saveEdit = async (e) => {
    e.preventDefault();
    const body = { user_id: edit.id };
    if (edit.credit !== String(edit.oldCredit)) {
      const credit = Number(edit.credit);
      if (edit.credit === "" || !Number.isInteger(credit) || credit < 0) {
        setNote({ ok: false, text: "Credit 0 ya usse bada poora number hona chahiye" });
        return;
      }
      body.credit = credit;
    }
    if (edit.password.trim()) {
      if (edit.password.trim().length < 3) {
        setNote({ ok: false, text: "Password bahut chhota hai" });
        return;
      }
      body.password = edit.password.trim();
    }
    if (isAdmin && edit.role !== edit.oldRole) body.role = edit.role;

    const ok = await run(() => call("update-user/", body), "User update ho gaya");
    if (ok) {
      setEdit(null);
      loadUsers();
    }
  };

  const toggle = async (u) => {
    if (await run(() => call("toggle-status/", { user_id: u.id }), "Status badal gaya")) loadUsers();
  };

  const remove = async () => {
    const ok = await run(() => call("delete-user/", { user_id: toDelete.id }), "User delete ho gaya");
    setToDelete(null);
    if (ok) loadUsers();
  };

  const shown = users.filter((u) => u.username.toLowerCase().includes(search.trim().toLowerCase()));

  const switchTab = (t) => {
    setTab(t);
    setNote(null);
  };

  return (
    <div className="um">
      <style>{CSS}</style>

      <div className="um-card">
        <div className="um-tabs">
          <button type="button" className={tab === "add" ? "on" : ""} onClick={() => switchTab("add")}>Add User</button>
          <button type="button" className={tab === "manage" ? "on" : ""} onClick={() => switchTab("manage")}>Manage User</button>
        </div>

        {note && <div className={"um-note " + (note.ok ? "ok" : "bad")}>{note.text}</div>}

        {tab === "add" && (
          <form className="um-form" onSubmit={addUser}>
            <label>Username
              <input value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} autoComplete="off" />
            </label>
            <label>Password
              <input type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} autoComplete="new-password" />
            </label>
            <label>Role
              <select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
                <option value="user">User</option>
                {isAdmin && <option value="reseller">Reseller</option>}
              </select>
            </label>
            <button type="submit" className="um-btn" disabled={busy}>{busy ? "Saving..." : "Add User"}</button>
          </form>
        )}

        {tab === "manage" && (
          <>
            <div className="um-bar">
              <input placeholder="Search username" value={search} onChange={(e) => setSearch(e.target.value)} />
              <button type="button" className="um-btn gray" onClick={loadUsers} disabled={loading}>Refresh</button>
            </div>
            <div className="um-scroll">
              <table>
                <thead>
                  <tr><th>#</th><th>Username</th><th>Role</th><th>Parent</th><th>Credit</th><th>Status</th><th>Action</th></tr>
                </thead>
                <tbody>
                  {loading ? (
                    <tr><td colSpan="7">Loading...</td></tr>
                  ) : shown.length === 0 ? (
                    <tr><td colSpan="7">Koi user nahi mila</td></tr>
                  ) : (
                    shown.map((u, i) => {
                      const self = String(u.id) === String(me.id);
                      return (
                        <tr key={u.id}>
                          <td>{i + 1}</td>
                          <td><b>{u.username}</b></td>
                          <td>{u.role}</td>
                          <td>{u.parent || "-"}</td>
                          <td>{u.credit}</td>
                          <td><span className={"um-tag " + (u.status === "Active" ? "ok" : "bad")}>{u.status}</span></td>
                          <td className="um-acts">
                            {(isAdmin || !self) && (
                              <button type="button" className="um-btn sm" onClick={() => setEdit({ id: u.id, username: u.username, credit: String(u.credit), oldCredit: u.credit, role: u.role, oldRole: u.role, password: "" })}>Edit</button>
                            )}
                            {!self && (
                              <>
                                <button type="button" className="um-btn sm gray" disabled={busy} onClick={() => toggle(u)}>{u.status === "Active" ? "Deactivate" : "Activate"}</button>
                                <button type="button" className="um-btn sm red" onClick={() => setToDelete(u)}>Delete</button>
                              </>
                            )}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>

      {edit && (
        <div className="um-over">
          <form className="um-modal" onSubmit={saveEdit}>
            <h3>Edit: {edit.username}</h3>
            {note && !note.ok && <div className="um-note bad">{note.text}</div>}
            <label>Credit
              <input type="number" min="0" step="1" value={edit.credit} onChange={(e) => setEdit({ ...edit, credit: e.target.value })} />
            </label>
            <label>Naya password (khali chhodo to nahi badlega)
              <input type="password" value={edit.password} onChange={(e) => setEdit({ ...edit, password: e.target.value })} autoComplete="new-password" />
            </label>
            {isAdmin && String(edit.id) !== String(me.id) && (
              <label>Role
                <select value={edit.role} onChange={(e) => setEdit({ ...edit, role: e.target.value })}>
                  <option value="user">User</option>
                  <option value="reseller">Reseller</option>
                  <option value="admin">Admin</option>
                </select>
              </label>
            )}
            <div className="um-row">
              <button type="submit" className="um-btn" disabled={busy}>Save</button>
              <button type="button" className="um-btn gray" onClick={() => { setEdit(null); setNote(null); }}>Cancel</button>
            </div>
          </form>
        </div>
      )}

      {toDelete && (
        <div className="um-over">
          <div className="um-modal">
            <h3>"{toDelete.username}" ko delete karein?</h3>
            <p>Iski campaigns aur credit history bhi delete ho jaayegi.</p>
            <div className="um-row">
              <button type="button" className="um-btn red" disabled={busy} onClick={remove}>Yes, Delete</button>
              <button type="button" className="um-btn gray" onClick={() => setToDelete(null)}>Cancel</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

const CSS = `
.um{font-family:'Inter',system-ui,sans-serif;color:#334155}
.um *{box-sizing:border-box}
.um-card{background:#fff;border:1px solid #e2e8f0;border-radius:14px;padding:20px}
.um-tabs{display:flex;gap:6px;background:#f1f5f9;padding:6px;border-radius:12px;margin-bottom:18px}
.um-tabs button{flex:1;border:0;background:transparent;border-radius:8px;padding:10px;font-weight:600;cursor:pointer;color:#334155}
.um-tabs button.on{background:#059669;color:#fff}
.um label{display:flex;flex-direction:column;gap:5px;font-size:13px;font-weight:600}
.um input,.um select{border:1px solid #cbd5e1;border-radius:8px;padding:9px 12px;font-size:14px;background:#fff;color:#0f172a;outline:0}
.um input:focus,.um select:focus{border-color:#059669}
.um-form{display:flex;flex-direction:column;gap:14px;max-width:380px}
.um-btn{border:0;border-radius:8px;background:#059669;color:#fff;padding:10px 18px;font-weight:600;font-size:13px;cursor:pointer}
.um-btn.sm{padding:6px 10px;font-size:12px}
.um-btn.gray{background:#64748b}.um-btn.red{background:#dc2626}
.um-btn:disabled{opacity:.6;cursor:not-allowed}
.um-note{padding:10px 14px;border-radius:8px;margin-bottom:14px;font-size:13px}
.um-note.ok{background:#dcfce7;color:#166534}.um-note.bad{background:#fee2e2;color:#991b1b}
.um-bar{display:flex;gap:10px;margin-bottom:12px;flex-wrap:wrap}
.um-scroll{overflow-x:auto}
.um table{width:100%;border-collapse:collapse;font-size:13px;text-align:left}
.um th{background:#f8fafc;padding:10px;font-size:11px;text-transform:uppercase}
.um td{padding:10px;border-top:1px solid #eef2f6}
.um-acts{display:flex;gap:6px;flex-wrap:wrap}
.um-tag{padding:3px 10px;border-radius:999px;font-size:11px;font-weight:700}
.um-tag.ok{background:#dcfce7;color:#166534}.um-tag.bad{background:#fee2e2;color:#991b1b}
.um-over{position:fixed;inset:0;background:rgba(15,23,42,.55);display:flex;align-items:center;justify-content:center;z-index:3000;padding:16px}
.um-modal{background:#fff;border-radius:14px;padding:22px;width:100%;max-width:380px;display:flex;flex-direction:column;gap:12px}
.um-modal h3{margin:0;font-size:16px}
.um-row{display:flex;gap:10px}
`;