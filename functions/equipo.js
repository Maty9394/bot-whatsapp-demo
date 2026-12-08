const {acceso, fallo, exigir, ROLES} = require("./acceso");

// Equipo de una empresa: el administrador da de alta a recepcion y a los
// profesionales, y puede cambiarles el rol o quitarles el acceso.
const MAX_EQUIPO = 30;

const validar = (d, esAlta) => {
  const rol = String(d.rol || "");
  if (!ROLES.includes(rol)) {
    throw fallo("invalid-argument", "Elegí un rol válido.");
  }
  const profesionalId = rol === "profesional" ?
    String(d.profesionalId || "") : "";
  if (rol === "profesional" && !profesionalId) {
    throw fallo("invalid-argument", "Elegí a qué profesional corresponde.");
  }
  const out = {rol, profesionalId};
  if (esAlta) {
    const email = String(d.email || "").trim().toLowerCase();
    const password = String(d.password || "");
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      throw fallo("invalid-argument", "El email no es válido.");
    }
    if (password.length < 8) {
      throw fallo("invalid-argument",
          "La contraseña debe tener al menos 8 caracteres.");
    }
    out.email = email;
    out.password = password;
    out.nombre = String(d.nombre || "").trim().slice(0, 60);
  }
  return out;
};

const listarEquipo = async (db, auth, uid, d) => {
  const {eid, yo} = await acceso(db, uid, d);
  exigir(yo, "admin");
  const q = await db.collection("usuarios").where("empresaId", "==", eid).get();
  const filas = await Promise.all(q.docs.map(async (x) => {
    const u = await auth.getUser(x.id).catch(() => null);
    return {
      uid: x.id, email: u?.email || "", nombre: u?.displayName || "",
      rol: x.data().rol || "admin", profesionalId: x.data().profesionalId || "",
    };
  }));
  return {equipo: filas.sort((a, b) => a.email.localeCompare(b.email))};
};

const crearMiembro = async (db, auth, uid, d) => {
  const {eid, yo} = await acceso(db, uid, d);
  exigir(yo, "admin");
  const v = validar(d, true);
  const actuales = await db.collection("usuarios")
      .where("empresaId", "==", eid).get();
  if (actuales.size >= MAX_EQUIPO) {
    throw fallo("failed-precondition", "Llegaste al máximo de usuarios.");
  }
  if (v.rol === "profesional") {
    const p = await db.doc(`empresas/${eid}/profesionales/${v.profesionalId}`)
        .get();
    if (!p.exists) throw fallo("not-found", "Ese profesional no existe.");
  }
  let user;
  try {
    user = await auth.createUser({
      email: v.email, password: v.password,
      ...(v.nombre ? {displayName: v.nombre} : {}),
    });
  } catch (e) {
    if (e.code === "auth/email-already-exists") {
      throw fallo("already-exists", "Ya existe un usuario con ese email.");
    }
    throw e;
  }
  await db.doc(`usuarios/${user.uid}`).set({
    empresaId: eid, rol: v.rol,
    ...(v.profesionalId ? {profesionalId: v.profesionalId} : {}),
  });
  return {uid: user.uid};
};

// Cambia el rol de un miembro. No se puede dejar la empresa sin admin.
const cambiarMiembro = async (db, auth, uid, d) => {
  const {eid, yo} = await acceso(db, uid, d);
  exigir(yo, "admin");
  const v = validar(d, false);
  const objetivo = String(d.uid || "");
  const ref = db.doc(`usuarios/${objetivo}`);
  const u = await ref.get();
  if (!u.exists || u.data().empresaId !== eid) {
    throw fallo("not-found", "No encontramos a esa persona.");
  }
  if ((u.data().rol || "admin") === "admin" && v.rol !== "admin") {
    const admins = (await db.collection("usuarios")
        .where("empresaId", "==", eid).get()).docs
        .filter((x) => (x.data().rol || "admin") === "admin");
    if (admins.length <= 1) {
      throw fallo("failed-precondition",
          "Tiene que quedar al menos un administrador.");
    }
  }
  await ref.set({
    empresaId: eid, rol: v.rol,
    ...(v.profesionalId ? {profesionalId: v.profesionalId} : {}),
  });
  return {ok: true};
};

const quitarMiembro = async (db, auth, uid, d) => {
  const {eid, yo} = await acceso(db, uid, d);
  exigir(yo, "admin");
  const objetivo = String(d.uid || "");
  if (objetivo === uid) {
    throw fallo("failed-precondition", "No podés quitarte a vos mismo.");
  }
  const ref = db.doc(`usuarios/${objetivo}`);
  const u = await ref.get();
  if (!u.exists || u.data().empresaId !== eid) {
    throw fallo("not-found", "No encontramos a esa persona.");
  }
  await ref.delete();
  await auth.deleteUser(objetivo).catch(() => {});
  return {ok: true};
};

module.exports = {listarEquipo, crearMiembro, cambiarMiembro, quitarMiembro};
