const logger = require("firebase-functions/logger");
const {FieldValue, Timestamp} = require("firebase-admin/firestore");
const wa = require("./wa");
const {dentroDeVentana} = require("./avisos");

// Plantilla que hay que crear y aprobar en Meta (ver README del panel).
const PLANTILLA = "encuesta_turno";
const IDIOMA = "es_AR";
// Se pregunta pasadas unas horas de la atencion, no al instante.
const ESPERA_HORAS = 2;
// Si el servidor estuvo caido, se recupera hasta esta cantidad de horas.
const GRACIA_HORAS = 36;
// Mensajes maximos por empresa en cada corrida.
const MAX_POR_CORRIDA = 100;
// No se le pregunta dos veces al mismo cliente dentro de este plazo.
const ENTRE_ENCUESTAS_DIAS = 7;

// Respuestas posibles: botones de la encuesta y su puntaje.
const OPCIONES = [["5", "Muy buena"], ["3", "Regular"], ["1", "Mala"]];

const primerNombre = (c) => (c?.nombre || "").split(" ")[0] || "";

const textoPregunta = (emp, nombre) =>
  `${nombre ? `Hola ${nombre}. ` : "Hola. "}Gracias por venir a ` +
  `${emp.nombre}. ¿Cómo fue tu atención?`;

const enviarPregunta = async (db, eid, emp, phoneId, tel, nombre, turnoId) => {
  const payload = (p) => `ev|${turnoId}|${p}`;
  if (await dentroDeVentana(db, eid, tel)) {
    const ok = await wa.botones(phoneId, tel, textoPregunta(emp, nombre),
        OPCIONES.map(([p, t]) => [payload(p), t]));
    return ok ? "texto" : false;
  }
  const ok = await wa.plantilla(phoneId, tel, PLANTILLA, IDIOMA, [
    {
      type: "body",
      parameters: [
        {type: "text", text: nombre || "!"},
        {type: "text", text: emp.nombre},
      ],
    },
    ...OPCIONES.map(([p], i) => ({
      type: "button", sub_type: "quick_reply", index: String(i),
      parameters: [{type: "payload", payload: payload(p)}],
    })),
  ]);
  return ok ? "plantilla" : false;
};

// Pregunta como fue la atencion a quienes asistieron hace unas horas. Una
// sola vez por turno, y nunca a quien pidio no recibir avisos.
const enviarEncuestas = async (db, ahora = Date.now()) => {
  const empresas = await db.collection("empresas").get();
  let enviadas = 0;
  for (const emp of empresas.docs) {
    const e = emp.data();
    if (e.activa === false || e.encuestaActiva !== true) continue;
    try {
      enviadas += await porEmpresa(db, emp.id, e, ahora);
    } catch (err) {
      logger.error("Error en encuestas", {eid: emp.id, message: err.message});
    }
  }
  return enviadas;
};

const porEmpresa = async (db, eid, emp, ahora) => {
  const ref = db.doc(`empresas/${eid}`);
  const num = await db.collection("numeros")
      .where("empresaId", "==", eid).limit(1).get();
  if (num.empty) return 0;
  const phoneId = num.docs[0].id;

  const hasta = ahora - ESPERA_HORAS * 3600000;
  const desde = ahora - GRACIA_HORAS * 3600000;
  const snap = await ref.collection("turnos")
      .where("inicio", ">=", Timestamp.fromMillis(desde - 24 * 3600000))
      .where("inicio", "<=", Timestamp.fromMillis(hasta)).get();

  const candidatos = snap.docs
      .filter((t) => {
        const d = t.data();
        return d.estado === "asistio" && !d.encuestaEnviada &&
          d.fin.toMillis() <= hasta && d.fin.toMillis() >= desde;
      })
      .sort((a, b) => a.data().fin.toMillis() - b.data().fin.toMillis());

  let n = 0;
  const preguntados = new Set();
  for (const t of candidatos) {
    if (n >= MAX_POR_CORRIDA) break;
    const tel = t.data().clienteId;
    if (!tel || tel.startsWith("sim_") || preguntados.has(tel)) continue;

    const cliRef = ref.collection("clientes").doc(tel);
    const cli = (await cliRef.get()).data();
    if (cli?.noRecontactar === true) continue;
    const ultima = cli?.encuestaAt?.toMillis?.() || 0;
    if (ahora - ultima < ENTRE_ENCUESTAS_DIAS * 86400000) continue;

    const via = await enviarPregunta(db, eid, emp, phoneId, tel,
        primerNombre(cli), t.id);
    if (!via) {
      logger.warn("Encuesta no enviada", {eid, turno: t.id});
      continue;
    }
    n++;
    preguntados.add(tel);
    await Promise.all([
      t.ref.update({encuestaEnviada: true}),
      cliRef.set({encuestaAt: FieldValue.serverTimestamp()}, {merge: true}),
    ]);
  }
  return n;
};

// Guarda la respuesta del paciente y devuelve el texto con que se le agradece.
// Devuelve null si el turno no es suyo o ya respondio.
const registrarRespuesta = async (db, eid, emp, tel, turnoId, puntaje) => {
  if (!OPCIONES.some(([p]) => p === puntaje)) return null;
  const ref = db.doc(`empresas/${eid}/turnos/${turnoId}`);
  const ok = await db.runTransaction(async (tx) => {
    const t = (await tx.get(ref)).data();
    if (!t || t.clienteId !== tel || t.encuesta) return false;
    tx.update(ref, {
      encuesta: {puntaje: Number(puntaje), at: FieldValue.serverTimestamp()},
    });
    return true;
  });
  if (!ok) return null;
  const n = Number(puntaje);
  const resena = /^https:\/\//.test(emp.resenaUrl || "") ? emp.resenaUrl : "";
  if (n === 5) {
    return resena ?
      `¡Gracias! Si tenés un minuto, tu reseña nos ayuda mucho: ${resena}` :
      "¡Gracias por tu opinión!";
  }
  if (n === 3) {
    return "Gracias por contarnos. Si querés decirnos qué podríamos " +
      "mejorar, escribinos por acá.";
  }
  return "Lamentamos que no haya sido buena. Contanos por acá qué pasó y " +
    "te respondemos personalmente.";
};

module.exports = {
  enviarEncuestas, registrarRespuesta, PLANTILLA, OPCIONES, textoPregunta,
};
