const wa = require("./wa");
const {guardar, MAX} = require("./registro");

const VENTANA_MS = 24 * 60 * 60 * 1000;

const fallo = (http, message) =>
  Object.assign(new Error(message), {http, code: http});

// Permite escribir a un cliente desde el panel. Solo el personal de esa
// empresa (o el superadmin) y solo dentro de las 24 horas de WhatsApp.
const enviarComoAgente = async (db, uid, datos) => {
  const yo = (await db.doc(`usuarios/${uid}`).get()).data();
  if (!yo) throw fallo("permission-denied", "No tenés permiso.");
  if (yo.rol === "profesional") {
    throw fallo("permission-denied", "Tu rol no permite esta acción.");
  }
  const eid = yo.rol === "superadmin" ? String(datos.empresaId || "") :
    yo.empresaId;
  const tel = String(datos.telefono || "");
  const texto = String(datos.texto || "").trim();

  if (!eid) throw fallo("invalid-argument", "Falta la empresa.");
  if (!/^\d{8,20}$/.test(tel)) {
    throw fallo("invalid-argument", "El teléfono no es válido.");
  }
  if (!texto || texto.length > MAX) {
    throw fallo("invalid-argument",
        `El mensaje debe tener entre 1 y ${MAX} caracteres.`);
  }

  const emp = (await db.doc(`empresas/${eid}`).get()).data();
  if (!emp) throw fallo("not-found", "La empresa no existe.");
  if (emp.activa === false) {
    throw fallo("failed-precondition", "La empresa está pausada.");
  }

  const convRef = db.doc(`empresas/${eid}/conversaciones/${tel}`);
  const conv = (await convRef.get()).data();
  const ultimo = conv?.ultimoEntranteAt?.toMillis?.() || 0;
  if (Date.now() - ultimo > VENTANA_MS) {
    throw fallo("failed-precondition",
        "Pasaron más de 24 horas desde el último mensaje del cliente. " +
        "WhatsApp solo permite responder dentro de ese plazo.");
  }

  const num = await db.collection("numeros")
      .where("empresaId", "==", eid).limit(1).get();
  const phoneId = num.docs[0]?.id;
  if (!phoneId) {
    throw fallo("failed-precondition", "La empresa no tiene número cargado.");
  }

  const ok = await wa.texto(phoneId, tel, texto, true);
  if (!ok) throw fallo("unavailable", "WhatsApp no aceptó el mensaje.");

  await guardar(db, eid, tel, {
    dir: "out", origen: "agente", texto, autor: yo.email || uid,
  });
  // Si una persona escribe, el bot se queda callado hasta que se lo devuelvan.
  await convRef.set({derivada: true}, {merge: true});
  return {ok: true};
};

module.exports = {enviarComoAgente, VENTANA_MS};
