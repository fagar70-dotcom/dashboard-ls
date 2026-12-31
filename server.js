import express from "express";
import dotenv from "dotenv";
import bcrypt from "bcryptjs";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";

dotenv.config();
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
app.use(express.json());

const API_BASE = "https://lasorpresa.osweb.com.ar/api/index.php";
const API_KEY  = process.env.GESTION_API_KEY;
const USERS_FILE = path.join(__dirname, "users.json");
const ROLES_FILE = path.join(__dirname, "roles.json");
const CONFIG_FILE = path.join(__dirname, "config.json");

const SUCURSALES = ["24SET", "MENDO", "MUÑE", "SAL"];
const VISTAS_VALIDAS = ["diario", "montos", "metricas", "clima", "ranking", "vendedores"];
// Criterio de comparacion con el ano anterior:
//   dia_semana  = mismo dia de la semana del ano anterior (fecha - 364 dias)
//   misma_fecha = misma fecha del ano anterior (mismo dia y mes)
const CRITERIOS_VALIDOS = ["dia_semana", "misma_fecha"];
const CRITERIO_DEFAULT = "dia_semana";

// Las contrasenias se guardan hasheadas (bcrypt), nunca en texto plano.
const esHash = v => typeof v === "string" && /^\$2[aby]\$/.test(v);
const hashPass = p => bcrypt.hashSync(String(p), 10);

function loadRoles() {
  try { return JSON.parse(fs.readFileSync(ROLES_FILE, "utf8")); }
  catch {
    const def = {
      admin:     { vistas:["diario","montos","metricas"], verMontos:true,  label:"Administrador", fijo:true },
      encargado: { vistas:["diario"],                     verMontos:false, label:"Encargado" },
    };
    fs.writeFileSync(ROLES_FILE, JSON.stringify(def, null, 2), "utf8");
    return def;
  }
}
function saveRoles(r) { fs.writeFileSync(ROLES_FILE, JSON.stringify(r, null, 2), "utf8"); }
let ROLES = loadRoles();

function loadUsers() {
  let users;
  try { users = JSON.parse(fs.readFileSync(USERS_FILE, "utf8")); }
  catch {
    users = { admin: { pass: hashPass("admin123"), role: "admin", sucursal: null, label: "Administrador" } };
    saveUsers(users);
    return users;
  }
  // Si quedo alguna clave en texto plano (archivo viejo), se hashea al arrancar.
  let migrado = false;
  for (const u of Object.values(users)) {
    if (u && typeof u.pass === "string" && !esHash(u.pass)) { u.pass = hashPass(u.pass); migrado = true; }
  }
  if (migrado) { saveUsers(users); console.log("Contrasenias en texto plano migradas a hash"); }
  return users;
}
function saveUsers(users) { fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2), "utf8"); }
let USERS = loadUsers();

function loadConfig() {
  try {
    const c = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
    if (!CRITERIOS_VALIDOS.includes(c.criterio)) c.criterio = CRITERIO_DEFAULT;
    return c;
  } catch {
    const def = { criterio: CRITERIO_DEFAULT };
    saveConfig(def);
    return def;
  }
}
function saveConfig(c) { fs.writeFileSync(CONFIG_FILE, JSON.stringify(c, null, 2), "utf8"); }
let CONFIG = loadConfig();

const sessions = {};
const makeToken = () => Math.random().toString(36).slice(2) + Date.now().toString(36);

app.post("/api/login", (req, res) => {
  const { user, pass } = req.body || {};
  const key = (user || "").trim().toLowerCase();
  const realKey = Object.keys(USERS).find(k => k.toLowerCase() === key);
  const u = realKey ? USERS[realKey] : null;
  const passOk = u && (esHash(u.pass)
    ? bcrypt.compareSync(String(pass || ""), u.pass)
    : u.pass === pass);
  if (!passOk) return res.status(401).json({ ok: false, error: "Credenciales inválidas" });
  const token = makeToken();
  sessions[token] = { user: realKey, ...u };
  res.json({ ok: true, token, role: u.role, sucursal: u.sucursal, label: u.label || realKey });
});

function auth(req, res, next) {
  const token = (req.headers.authorization || "").replace("Bearer ", "");
  const s = sessions[token];
  if (!s) return res.status(401).json({ ok: false, error: "No autorizado" });
  req.session = s;
  next();
}
function adminOnly(req, res, next) {
  if (req.session.role !== "admin") return res.status(403).json({ ok: false, error: "Solo admin" });
  next();
}

app.get("/api/roles", auth, (req, res) => res.json({ ok: true, roles: ROLES }));

app.put("/api/roles/:rol", auth, adminOnly, (req, res) => {
  const r = ROLES[req.params.rol];
  if (!r) return res.status(404).json({ ok: false, error: "No existe" });
  if (r.fijo) return res.status(400).json({ ok: false, error: "Rol no editable" });
  const { vistas, verMontos } = req.body || {};
  if (vistas) r.vistas = vistas.filter(v => VISTAS_VALIDAS.includes(v));
  if (verMontos !== undefined) r.verMontos = !!verMontos;
  saveRoles(ROLES);
  res.json({ ok: true });
});

// Criterio de comparacion: lo lee cualquier usuario logueado, lo cambia solo el admin.
app.get("/api/config", auth, (req, res) => res.json({ ok: true, config: CONFIG }));

app.put("/api/config", auth, adminOnly, (req, res) => {
  const { criterio } = req.body || {};
  if (!CRITERIOS_VALIDOS.includes(criterio))
    return res.status(400).json({ ok: false, error: "Criterio invalido" });
  CONFIG = { ...CONFIG, criterio };
  saveConfig(CONFIG);
  res.json({ ok: true, config: CONFIG });
});

app.get("/api/users", auth, adminOnly, (req, res) => {
  const safe = {};
  for (const [k, v] of Object.entries(USERS)) {
    safe[k] = { role: v.role, sucursal: v.sucursal, label: v.label };
  }
  res.json({ ok: true, users: safe });
});

// Respaldo del archivo de usuarios. Trae los hashes, no las contrasenias:
// es seguro guardarlo en el repo y sirve para que un deploy restaure el estado actual.
app.get("/api/users/export", auth, adminOnly, (req, res) => {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Disposition", 'attachment; filename="users.json"');
  res.send(JSON.stringify(USERS, null, 2));
});

app.put("/api/users/:user", auth, adminOnly, (req, res) => {
  const key = req.params.user.trim().toLowerCase();
  const { pass, role, sucursal, label } = req.body || {};
  const existing = USERS[key];
  if (!existing && !pass) return res.status(400).json({ ok: false, error: "Contraseña requerida" });
  if (role === "encargado" && !SUCURSALES.includes(sucursal))
    return res.status(400).json({ ok: false, error: "Encargado necesita sucursal válida" });
  USERS[key] = {
    pass: pass ? hashPass(pass) : existing?.pass,
    role: role === "admin" ? "admin" : "encargado",
    sucursal: role === "admin" ? null : sucursal,
    label: label || key,
  };
  saveUsers(USERS);
  res.json({ ok: true });
});

app.delete("/api/users/:user", auth, adminOnly, (req, res) => {
  const key = req.params.user.trim().toLowerCase();
  if (key === "admin") return res.status(400).json({ ok: false, error: "No se puede borrar admin" });
  delete USERS[key];
  saveUsers(USERS);
  res.json({ ok: true });
});

async function callOsweb(endpoint, body) {
  const r = await fetch(`${API_BASE}?endpoint=${endpoint}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${API_KEY}` },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  try { return JSON.parse(text); }
  catch { return { ok: false, error: "Respuesta no-JSON", raw: text }; }
}

app.post("/api/ventas", auth, async (req, res) => {
  try {
    let { action, fecha_desde, fecha_fin, sucursales } = req.body;
    if (req.session.role === "encargado") {
      const rol = ROLES[req.session.role] || {};
      if (action === "montos_por_tipo" && !rol.verMontos)
        return res.status(403).json({ ok: false, error: "Sin permiso para montos" });
      // detalle_ventas (solo vendedor/cantidad/articulo, sin montos) se deja pasar sin
      // forzar la sucursal: lo usa la pestania Ranking para el Top 10 global entre locales.
      if (action !== "detalle_ventas") sucursales = req.session.sucursal;
    }
    const data = await callOsweb("ventas_ls", {
      action,
      buscar_inicio: fecha_desde,
      buscar_fin: fecha_fin,
      listasuc: sucursales || "",
      solo_impstock: 0,
    });
    res.json(data);
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

function parseTotalPorSuc(text) {
  const out = {};
  const lines = (text || "").split("\n").map(l => l.trim()).filter(l => l.includes("|"));
  for (const line of lines) {
    if (/^\|?[\s:|-]+\|?$/.test(line)) continue;
    const cells = line.split("|").map(c => c.replace(/\*/g, "").trim()).filter(Boolean);
    const suc = cells[0];
    if (["24SET","MENDO","MUÑE","SAL"].includes(suc)) {
      out[suc] = parseFloat((cells[3]||"0").replace(/\./g,"").replace(",",".")) || 0;
    }
  }
  return out;
}

app.post("/api/variaciones", auth, async (req, res) => {
  try {
    const { fecha_desde, fecha_fin } = req.body;
    const [hoyData, refData] = await Promise.all([
      callOsweb("ventas_ls", { action:"unidades_sucursal_tipo", buscar_inicio:fecha_desde, buscar_fin:fecha_desde, listasuc:"", solo_impstock:0 }),
      callOsweb("ventas_ls", { action:"unidades_sucursal_tipo", buscar_inicio:fecha_fin, buscar_fin:fecha_fin, listasuc:"", solo_impstock:0 }),
    ]);
    const hoy = parseTotalPorSuc(hoyData?.texto || hoyData?.raw || "");
    const ref = parseTotalPorSuc(refData?.texto || refData?.raw || "");
    const variaciones = {};
    for (const suc of ["24SET","MENDO","MUÑE","SAL"]) {
      const h = hoy[suc]||0, a = ref[suc]||0;
      variaciones[suc] = a ? Number((((h-a)/a)*100).toFixed(1)) : null;
    }
    res.json({ ok: true, variaciones });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.use(express.static(path.join(__dirname, "client/dist")));
app.get("*", (req, res) => res.sendFile(path.join(__dirname, "client/dist/index.html")));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Dashboard corriendo en puerto ${PORT}`));
