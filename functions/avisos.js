const {DateTime} = require("luxon");
const wa = require("./wa");
const {phoneIdDe} = require("./acceso");
const {etiquetasDe} = require("./rubros");

const VENTANA_MS = 24 * 60 * 60 * 1000;
const IDIOMA = "es_AR";
// Plantillas que hay que crear y aprobar en Meta (ver README del panel).
const PLANTILLA_AVISO = "turno_actualizado";
const PLANTILLA_LIBERADO = "turno_liberado";

const cuando = (emp, ms) =>
  DateTime.fromMillis(ms, {zone: emp.zonaHoraria}).setLocale("es")
      .toFormat("cccc d/MM 'a las' HH:mm");

const dentroDeVentana = async (db, eid, tel) => {
  const conv = (await db.doc(`empresas/${eid}/conversaciones/${tel}`).get())
      .data();
  const ult = conv?.ultimoEntranteAt?.toMillis?.() || 0;
  return Date.now() - ult < VENTANA_MS;
};

const nombreCliente = async (db, eid, tel) => {
  const c = (await db.doc(`empresas/${eid}/clientes/${tel}`).get()).data();
  return (c?.nombre || "").split(" ")[0] || "";
};

// Avisa a un cliente de un cambio en su turno. Dentro de las 24 horas de
// WhatsApp va como mensaje comun; fuera, como plantilla aprobada.
// Devuelve "texto", "plantilla" o false si no se pudo avisar.
const avisarCambio = async (db, eid, emp, tel, detalle) => {
  const phoneId = await phoneIdDe(db, eid);
  if (!phoneId) return false;
  const nombre = await nombreCliente(db, eid, tel);
  const saludo = nombre ? `Hola ${nombre}. ` : "Hola. ";
  if (await dentroDeVentana(db, eid, tel)) {
    const ok = await wa.texto(phoneId, tel,
        `${saludo}${detalle} — ${emp.nombre}`);
    return ok ? "texto" : false;
  }
  const ok = await wa.plantilla(phoneId, tel, PLANTILLA_AVISO, IDIOMA, [{
    type: "body",
    parameters: [
      {type: "text", text: nombre || "!"},
      {type: "text", text: emp.nombre},
      {type: "text", text: detalle},
    ],
  }]);
  return ok ? "plantilla" : false;
};

// Ofrece un horario que se libero a alguien de la lista de espera.
const avisarLiberado = async (db, eid, emp, phoneId, tel, detalle, payload) => {
  const nombre = await nombreCliente(db, eid, tel);
  const ref = etiquetasDe(emp).turno.s;
  if (await dentroDeVentana(db, eid, tel)) {
    return wa.botones(phoneId, tel,
        `${nombre ? `Hola ${nombre}. ` : ""}Se liberó un ${ref}: ${detalle}. ` +
        "¿Lo querés?",
        [[payload, "Sí, lo quiero"], ["no", "No, gracias"]]);
  }
  return wa.plantilla(phoneId, tel, PLANTILLA_LIBERADO, IDIOMA, [
    {
      type: "body",
      parameters: [
        {type: "text", text: nombre || "!"},
        {type: "text", text: detalle},
      ],
    },
    {
      type: "button", sub_type: "quick_reply", index: "0",
      parameters: [{type: "payload", payload}],
    },
  ]);
};

module.exports = {
  avisarCambio, avisarLiberado, cuando, dentroDeVentana,
  PLANTILLA_AVISO, PLANTILLA_LIBERADO,
};
