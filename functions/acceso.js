const fallo = (http, message) =>
  Object.assign(new Error(message), {http, code: http});

// Quien llama a una funcion del panel: personal de una empresa o superadmin
// (que indica la empresa). Devuelve la empresa y el perfil.
const acceso = async (db, uid, datos) => {
  const yo = (await db.doc(`usuarios/${uid}`).get()).data();
  if (!yo) throw fallo("permission-denied", "No tenés permiso.");
  const eid = yo.rol === "superadmin" ? String(datos.empresaId || "") :
    yo.empresaId;
  if (!eid) throw fallo("invalid-argument", "Falta la empresa.");
  const emp = (await db.doc(`empresas/${eid}`).get()).data();
  if (!emp) throw fallo("not-found", "La empresa no existe.");
  if (emp.activa === false) {
    throw fallo("failed-precondition", "La empresa está pausada.");
  }
  return {eid, emp, yo};
};

// Roles del personal de una empresa. Sin rol guardado se trata como admin
// (asi eran todos los usuarios creados antes de que existieran los roles).
//  - admin: todo.
//  - recepcion: agenda, chats, clientes y cobros; no toca la configuracion.
//  - profesional: solo su agenda y sus pacientes (yo.profesionalId).
const ROLES = ["admin", "recepcion", "profesional"];
const rolDe = (yo) => (yo.rol === "superadmin" ? "admin" : yo.rol || "admin");

// Corta si el rol de quien llama no esta entre los permitidos.
const exigir = (yo, ...roles) => {
  if (!roles.includes(rolDe(yo))) {
    throw fallo("permission-denied", "Tu rol no permite esta acción.");
  }
};

// Un profesional solo puede tocar lo suyo.
const propio = (yo, profesionalId) => {
  if (rolDe(yo) === "profesional" &&
      (!yo.profesionalId || yo.profesionalId !== profesionalId)) {
    throw fallo("permission-denied", "Solo podés gestionar tu propia agenda.");
  }
};

const phoneIdDe = async (db, eid) => {
  const n = await db.collection("numeros")
      .where("empresaId", "==", eid).limit(1).get();
  return n.docs[0]?.id || null;
};

// Telefono argentino a la forma que usa WhatsApp en los webhooks (549...).
const normalizarTelefono = (entrada) => {
  let t = String(entrada || "").replace(/\D/g, "");
  t = t.replace(/^00/, "").replace(/^0+/, "");
  if (t.length === 10) t = "549" + t;
  else if (t.startsWith("54") && !t.startsWith("549") && t.length === 12) {
    t = "549" + t.slice(2);
  }
  return /^\d{8,20}$/.test(t) ? t : null;
};

// Administradores y superadmin solo pueden operar con una sesión que pasó
// por el segundo paso (app autenticadora). Recepción y profesionales no.
const exigir2fa = async (db, uid, token) => {
  const yo = (await db.doc(`usuarios/${uid}`).get()).data();
  if (!yo) return; // acceso() corta después con "sin permiso"
  if (rolDe(yo) !== "admin") return;
  if (token?.firebase?.sign_in_second_factor === "totp") return;
  throw fallo("failed-precondition",
      "Activá la verificación en dos pasos e ingresá de nuevo con tu código.");
};

module.exports = {
  exigir2fa, fallo, acceso, phoneIdDe, normalizarTelefono, ROLES, rolDe,
  exigir, propio,
};
