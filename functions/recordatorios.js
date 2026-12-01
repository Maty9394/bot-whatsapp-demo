const logger = require("firebase-functions/logger");
const {Timestamp, FieldValue} = require("firebase-admin/firestore");
const {DateTime} = require("luxon");
const wa = require("./wa");

const PLANTILLA = "recordatorio_turno";
const IDIOMA = "es_AR";
const HORAS_ANTES = 24;

const componentes = (nombre, d, cuando, turnoId) => [
  {
    type: "body",
    parameters: [
      {type: "text", text: nombre},
      {type: "text", text: d.practicaNombre},
      {type: "text", text: d.profesionalNombre},
      {type: "text", text: cuando},
    ],
  },
  {
    type: "button",
    sub_type: "quick_reply",
    index: "0",
    parameters: [{type: "payload", payload: `rc|${turnoId}`}],
  },
  {
    type: "button",
    sub_type: "quick_reply",
    index: "1",
    parameters: [{type: "payload", payload: `rx|${turnoId}`}],
  },
];

// Manda el recordatorio a los turnos que empiezan dentro de la ventana
// [HORAS_ANTES - 1, HORAS_ANTES] horas. Corre cada 15 minutos y marca
// cada turno como avisado para no repetirlo.
const enviarRecordatorios = async (db) => {
  const ahora = Date.now();
  const desde = Timestamp.fromMillis(ahora + (HORAS_ANTES - 1) * 3600000);
  const hasta = Timestamp.fromMillis(ahora + HORAS_ANTES * 3600000);

  const consultorios = await db.collection("consultorios").get();
  for (const cons of consultorios.docs) {
    const zona = cons.data().zonaHoraria;
    const num = await db.collection("numeros")
        .where("consultorioId", "==", cons.id).limit(1).get();
    if (num.empty) continue;
    const phoneId = num.docs[0].id;

    const snap = await cons.ref.collection("turnos")
        .where("inicio", ">=", desde)
        .where("inicio", "<", hasta).get();

    for (const t of snap.docs) {
      const d = t.data();
      if (d.estado !== "reservado" || d.recordatorioEnviado) continue;

      const pac = await cons.ref.collection("pacientes")
          .doc(d.pacienteId).get();
      const nombre = pac.data()?.nombre || "paciente";
      const cuando = DateTime.fromMillis(d.inicio.toMillis(), {zone: zona})
          .setLocale("es").toFormat("cccc dd/MM 'a las' HH:mm");

      const ok = await wa.plantilla(phoneId, d.pacienteId, PLANTILLA, IDIOMA,
          componentes(nombre, d, cuando, t.id));
      if (ok) {
        await t.ref.update({
          recordatorioEnviado: true,
          recordatorioAt: FieldValue.serverTimestamp(),
        });
      } else {
        logger.warn("Recordatorio no enviado", {cid: cons.id, turno: t.id});
      }
    }
  }
};

module.exports = {enviarRecordatorios};
