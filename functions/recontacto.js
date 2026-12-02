const logger = require("firebase-functions/logger");
const {FieldValue, Timestamp} = require("firebase-admin/firestore");
const {DateTime} = require("luxon");
const wa = require("./wa");
const {dentroDeVentana} = require("./avisos");
const {etiquetasDe} = require("./rubros");

// Plantilla que hay que crear y aprobar en Meta (ver README del panel).
const PLANTILLA = "recontacto_turno";
const IDIOMA = "es_AR";
// Si el servidor estuvo caido, se recupera hasta esta cantidad de dias.
const GRACIA_DIAS = 7;
// Mensajes maximos por empresa en cada corrida.
const MAX_POR_CORRIDA = 100;
// No se le escribe dos veces al mismo cliente dentro de este plazo.
const ENTRE_AVISOS_DIAS = 30;
const VIVOS = ["reservado", "confirmado", "asistio"];

const primerNombre = (c) => (c?.nombre || "").split(" ")[0] || "";

const textoAviso = (emp, nombre, servicio) => {
  const turno = etiquetasDe(emp).turno.s;
  return `${nombre ? `Hola ${nombre}. ` : "Hola. "}Ya pasó un tiempo desde ` +
    `tu último ${servicio} en ${emp.nombre}. ¿Querés sacar un ${turno}?`;
};

const enviarAviso = async (db, eid, emp, phoneId, tel, nombre, servicio) => {
  if (await dentroDeVentana(db, eid, tel)) {
    const ok = await wa.botones(phoneId, tel,
        textoAviso(emp, nombre, servicio),
        [["turno", `Sacar ${etiquetasDe(emp).turno.s}`.slice(0, 20)],
          ["norec", "No recibir avisos"]]);
    return ok ? "texto" : false;
  }
  const ok = await wa.plantilla(phoneId, tel, PLANTILLA, IDIOMA, [
    {
      type: "body",
      parameters: [
        {type: "text", text: nombre || "!"},
        {type: "text", text: servicio},
        {type: "text", text: emp.nombre},
      ],
    },
    {
      type: "button", sub_type: "quick_reply", index: "0",
      parameters: [{type: "payload", payload: "turno"}],
    },
    {
      type: "button", sub_type: "quick_reply", index: "1",
      parameters: [{type: "payload", payload: "norec"}],
    },
  ]);
  return ok ? "plantilla" : false;
};

// Avisa a los clientes cuyo ultimo turno cumplio el plazo que la empresa
// definio para ese servicio (campo `recontactoMeses`). Una sola vez por
// turno, y nunca si el cliente ya tiene otro turno despues o pidio no recibir
// avisos.
const enviarRecontactos = async (db, ahora = Date.now()) => {
  const empresas = await db.collection("empresas").get();
  let enviados = 0;
  for (const emp of empresas.docs) {
    const e = emp.data();
    if (e.activa === false || e.recontactoActivo !== true) continue;
    try {
      enviados += await porEmpresa(db, emp.id, e, ahora);
    } catch (err) {
      logger.error("Error en recontactos", {eid: emp.id, message: err.message});
    }
  }
  return enviados;
};

const porEmpresa = async (db, eid, emp, ahora) => {
  const ref = db.doc(`empresas/${eid}`);
  const servicios = (await ref.collection("servicios").get()).docs
      .map((d) => ({id: d.id, ...d.data()}))
      .filter((s) => Number.isInteger(s.recontactoMeses) &&
        s.recontactoMeses > 0);
  if (!servicios.length) return 0;

  const num = await db.collection("numeros")
      .where("empresaId", "==", eid).limit(1).get();
  if (num.empty) return 0;
  const phoneId = num.docs[0].id;

  const zona = emp.zonaHoraria;
  const hoy = DateTime.fromMillis(ahora, {zone: zona});
  // Ventana por servicio: [hoy - meses - gracia, hoy - meses]
  const ventana = new Map(servicios.map((s) => {
    const fin = hoy.minus({months: s.recontactoMeses});
    return [s.id, {
      desde: fin.minus({days: GRACIA_DIAS}).toMillis(),
      hasta: fin.toMillis(),
      nombre: s.nombre,
    }];
  }));
  const minimo = Math.min(...[...ventana.values()].map((v) => v.desde));
  const maximo = Math.max(...[...ventana.values()].map((v) => v.hasta));

  const snap = await ref.collection("turnos")
      .where("inicio", ">=", Timestamp.fromMillis(minimo))
      .where("inicio", "<=", Timestamp.fromMillis(maximo)).get();

  const candidatos = snap.docs
      .filter((t) => {
        const d = t.data();
        const v = ventana.get(d.servicioId);
        const ini = d.inicio.toMillis();
        return v && ini >= v.desde && ini <= v.hasta &&
          VIVOS.includes(d.estado) && !d.recontactoEnviado;
      })
      .sort((a, b) => b.data().inicio.toMillis() - a.data().inicio.toMillis());

  let n = 0;
  for (const t of candidatos) {
    if (n >= MAX_POR_CORRIDA) break;
    const d = t.data();
    const tel = d.clienteId;
    if (!tel) continue;

    const cliRef = ref.collection("clientes").doc(tel);
    const cli = (await cliRef.get()).data();
    if (cli?.noRecontactar === true) continue;
    const ultimoAviso = cli?.recontactoAt?.toMillis?.() || 0;
    if (ahora - ultimoAviso < ENTRE_AVISOS_DIAS * 86400000) continue;

    // Si ya tiene otro turno despues de ese, no hace falta avisarle.
    const suyos = await ref.collection("turnos")
        .where("clienteId", "==", tel).get();
    const hayOtro = suyos.docs.some((x) => x.id !== t.id &&
      x.data().estado !== "cancelado" &&
      x.data().inicio.toMillis() > d.inicio.toMillis());
    if (hayOtro) continue;

    const via = await enviarAviso(db, eid, emp, phoneId, tel,
        primerNombre(cli), ventana.get(d.servicioId).nombre);
    if (!via) {
      logger.warn("Recontacto no enviado", {eid, turno: t.id});
      continue;
    }
    n++;
    await Promise.all([
      t.ref.update({recontactoEnviado: true}),
      cliRef.set({recontactoAt: FieldValue.serverTimestamp()}, {merge: true}),
      ref.collection("recontactos").add({
        clienteId: tel, turnoId: t.id, servicioId: d.servicioId, via,
        at: FieldValue.serverTimestamp(),
      }),
    ]);
  }
  return n;
};

module.exports = {enviarRecontactos, PLANTILLA, textoAviso};
