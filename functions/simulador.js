const {FieldValue} = require("firebase-admin/firestore");
const {procesar} = require("./flujo");
const {acceso, exigir} = require("./acceso");
const {almacen, PREFIJO} = require("./simulacion");

// Chat de prueba del panel: corre el mismo bot que atiende por WhatsApp, pero
// con un cliente de prueba y sin enviar nada. Lo que se agenda es real (aparece
// en la agenda) y se borra con "Reiniciar".
const telDe = (uid) => `${PREFIJO}${uid}`;

const simular = async (db, uid, d) => {
  const {eid, emp, yo} = await acceso(db, uid, d);
  exigir(yo, "admin", "recepcion");
  const tel = telDe(uid);
  const estado = db.doc(`empresas/${eid}/simulacion/${uid}`);
  const conv = (await estado.get()).data();

  const opcion = String(d.opcion || "").slice(0, 200);
  const raw = opcion ? "" : String(d.texto || "").trim().slice(0, 1000);
  if (!opcion && !raw) return {mensajes: []};

  // Guarda lo que escribio el cliente de prueba para que la IA tenga el
  // contexto, sin tocar los contadores de la bandeja.
  await db.collection(`empresas/${eid}/conversaciones/${tel}/mensajes`).add({
    dir: "in", origen: "cliente",
    texto: opcion ? String(d.titulo || opcion).slice(0, 200) : raw,
    ts: FieldValue.serverTimestamp(),
  });

  const salida = [];
  const pideMenu = ["menu", "menú"].includes(raw.toLowerCase());
  if (conv?.derivada && !opcion && !pideMenu) {
    salida.push({
      tipo: "aviso", texto: "El chat está pasado a una persona, así que el " +
        "bot no responde. Escribí “menú” para volver al bot.",
    });
    return {mensajes: salida};
  }

  const c = {db, eid, phoneId: "simulado", from: tel, emp, opcion, raw};
  const r = (await almacen.run({salida}, () => procesar(c, {}, conv))) || {};
  await estado.set({
    derivada: r.derivada === true,
    pendiente: r.pendiente || FieldValue.delete(),
    actualizadoAt: FieldValue.serverTimestamp(),
  }, {merge: true});
  return {mensajes: salida};
};

// Borra todo lo que dejo la prueba: conversacion, cliente, turnos y espera.
const reiniciar = async (db, uid, d) => {
  const {eid, yo} = await acceso(db, uid, d);
  exigir(yo, "admin", "recepcion");
  const tel = telDe(uid);
  const base = `empresas/${eid}`;
  let borrados = 0;
  const borrar = async (refs) => {
    for (const r of refs) {
      await r.delete();
      borrados++;
    }
  };
  const msgs = await db.collection(`${base}/conversaciones/${tel}/mensajes`)
      .get();
  await borrar(msgs.docs.map((x) => x.ref));
  const turnos = await db.collection(`${base}/turnos`)
      .where("clienteId", "==", tel).get();
  await borrar(turnos.docs.map((x) => x.ref));
  const espera = await db.collection(`${base}/espera`)
      .where("clienteId", "==", tel).get();
  await borrar(espera.docs.map((x) => x.ref));
  await borrar([
    db.doc(`${base}/conversaciones/${tel}`),
    db.doc(`${base}/clientes/${tel}`),
    db.doc(`${base}/simulacion/${uid}`),
  ]);
  return {borrados};
};

module.exports = {simular, reiniciar};
