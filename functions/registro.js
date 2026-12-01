const {FieldValue} = require("firebase-admin/firestore");

const MAX = 1000;

// Texto legible de un mensaje entrante de WhatsApp.
const textoEntrante = (msg) => {
  const t = msg.text?.body ||
    msg.interactive?.list_reply?.title ||
    msg.interactive?.button_reply?.title ||
    msg.button?.text;
  if (t) return String(t).slice(0, MAX);
  const tipos = {
    image: "imagen", audio: "audio", video: "video", document: "documento",
    sticker: "sticker", location: "ubicación", contacts: "contacto",
  };
  return `[${tipos[msg.type] || "mensaje"}]`;
};

// Guarda un mensaje en el historial de la conversación y actualiza el
// resumen que muestra la bandeja.
const guardar = async (db, eid, tel, m) => {
  const conv = db.doc(`empresas/${eid}/conversaciones/${tel}`);
  await conv.collection("mensajes").add({
    dir: m.dir, origen: m.origen, texto: m.texto,
    ...(m.autor ? {autor: m.autor} : {}),
    ts: FieldValue.serverTimestamp(),
  });
  const meta = {
    ultimoTexto: m.texto.slice(0, 120),
    ultimoDir: m.dir,
    ultimoAt: FieldValue.serverTimestamp(),
  };
  if (m.dir === "in") {
    meta.ultimoEntranteAt = FieldValue.serverTimestamp();
    meta.noLeidos = FieldValue.increment(1);
  }
  await conv.set(meta, {merge: true});
};

// Gancho para wa.js: resuelve la empresa por el numero y guarda el mensaje.
const crearRegistro = (db) => {
  const cache = new Map();
  const eidDe = async (phoneId) => {
    if (!cache.has(phoneId)) {
      const n = await db.doc(`numeros/${phoneId}`).get();
      cache.set(phoneId, n.data()?.empresaId || null);
    }
    return cache.get(phoneId);
  };
  return async (phoneId, to, texto) => {
    const eid = await eidDe(phoneId);
    if (!eid || !texto) return;
    await guardar(db, eid, to, {
      dir: "out", origen: "bot", texto: texto.slice(0, MAX),
    });
  };
};

module.exports = {textoEntrante, guardar, crearRegistro, MAX};
