const {FieldValue} = require("firebase-admin/firestore");
const {DateTime} = require("luxon");
const turnos = require("./turnos");
const espera = require("./espera");
const {
  acceso, fallo, normalizarTelefono, phoneIdDe, propio,
} = require("./acceso");
const {avisarCambio, cuando} = require("./avisos");
const {etiquetasDe} = require("./rubros");

const ACTIVOS = ["reservado", "confirmado"];
const FECHA = /^\d{4}-\d{2}-\d{2}$/;
const HORA = /^\d{2}:\d{2}$/;

const cargar = async (db, eid, coleccion, id) => {
  const d = await db.doc(`empresas/${eid}/${coleccion}/${id}`).get();
  return d.exists ? {id: d.id, ...d.data()} : null;
};

const validarSlot = (d) => {
  if (!FECHA.test(String(d.fecha || "")) || !HORA.test(String(d.hora || ""))) {
    throw fallo("invalid-argument", "Fecha u hora no válidas.");
  }
};

const sujeto = (emp) => etiquetasDe(emp).turno.s;

// Horarios libres de un profesional para un servicio en una fecha. Al mover un
// turno se ignora a si mismo.
const horariosLibres = async (db, uid, d) => {
  const {eid, emp} = await acceso(db, uid, d);
  if (!FECHA.test(String(d.fecha || ""))) {
    throw fallo("invalid-argument", "La fecha no es válida.");
  }
  const [prof, servicio, bloqueos] = await Promise.all([
    cargar(db, eid, "profesionales", String(d.profesionalId || "-")),
    cargar(db, eid, "servicios", String(d.servicioId || "-")),
    turnos.cargarBloqueos(db, eid),
  ]);
  if (!prof || !servicio) {
    throw fallo("not-found", "Falta elegir servicio y profesional.");
  }
  const horas = await turnos.slotsDelDia(db, eid, prof, servicio, d.fecha,
      emp.zonaHoraria,
      {bloqueos, sinMargen: true, ignorar: d.ignorarTurnoId || undefined});
  return {horas, bloqueado: turnos.bloqueado(bloqueos, prof.id, d.fecha)};
};

const avisar = async (db, eid, emp, tel, detalle, quiere) =>
  quiere === false ? "no" :
    await avisarCambio(db, eid, emp, tel, detalle);

// El personal agenda un turno a mano (por ejemplo si el cliente llamo).
const crearTurno = async (db, uid, d) => {
  const {eid, emp, yo} = await acceso(db, uid, d);
  propio(yo, String(d.profesionalId || "-"));
  validarSlot(d);
  const tel = normalizarTelefono(d.telefono);
  if (!tel) throw fallo("invalid-argument", "El teléfono no es válido.");
  const [prof, servicio] = await Promise.all([
    cargar(db, eid, "profesionales", String(d.profesionalId || "-")),
    cargar(db, eid, "servicios", String(d.servicioId || "-")),
  ]);
  if (!prof || !servicio) {
    throw fallo("not-found", "Falta elegir servicio y profesional.");
  }

  const cRef = db.doc(`empresas/${eid}/clientes/${tel}`);
  const c = (await cRef.get()).data();
  const nombre = String(d.nombre || "").trim().slice(0, 60);
  if (!c?.nombre && nombre.length < 3) {
    throw fallo("invalid-argument",
        "Escribí el nombre del cliente (mínimo 3 letras).");
  }

  const sobre = d.sobreturno === true;
  let id;
  if (sobre) {
    const r = await turnos.reservarSobreturno(db, eid, {
      prof, servicio, fecha: d.fecha, hora: d.hora, zona: emp.zonaHoraria,
      cliente: tel, origen: "panel",
    });
    if (r.error === "bloqueado") {
      throw fallo("failed-precondition", "Ese día está bloqueado.");
    }
    if (r.error === "pasado") {
      throw fallo("failed-precondition", "Ese horario ya pasó.");
    }
    if (r.error === "limite") {
      throw fallo("failed-precondition",
          `Ya hay ${turnos.MAX_SOBRETURNOS_DIA} sobreturnos ese día para ` +
          `${prof.nombre}. Elegí otro día.`);
    }
    id = r.id;
  } else {
    id = await turnos.reservar(db, eid, {
      prof, servicio, fecha: d.fecha, hora: d.hora, zona: emp.zonaHoraria,
      cliente: tel, sinMargen: true, origen: "panel",
    });
  }
  if (!id) {
    throw fallo("failed-precondition",
        "Ese horario ya no está libre. Elegí otro.");
  }
  if (!c?.nombre) {
    await cRef.set({nombre, telefono: tel, creadoPor: "panel"},
        {merge: true});
  }
  await espera.cerrar(db, eid, tel, servicio.id);

  const ms = DateTime.fromISO(`${d.fecha}T${d.hora}`,
      {zone: emp.zonaHoraria}).toMillis();
  const aviso = await avisar(db, eid, emp, tel,
      `Agendamos un ${sobre ? "sobreturno" : sujeto(emp)} para vos: ` +
      `${servicio.nombre} con ` +
      `${prof.nombre}, ${cuando(emp, ms)}.`, d.avisar);
  return {turnoId: id, aviso};
};

const turnoActivo = async (db, eid, id) => {
  const t = await cargar(db, eid, "turnos", String(id || "-"));
  if (!t) throw fallo("not-found", "No encontramos ese turno.");
  if (!ACTIVOS.includes(t.estado)) {
    throw fallo("failed-precondition", "Ese turno ya no está activo.");
  }
  return t;
};

const reprogramarTurno = async (db, uid, d) => {
  const {eid, emp, yo} = await acceso(db, uid, d);
  validarSlot(d);
  const t = await turnoActivo(db, eid, d.turnoId);
  propio(yo, t.profesionalId);
  propio(yo, String(d.profesionalId || t.profesionalId));
  const [prof, servicio] = await Promise.all([
    cargar(db, eid, "profesionales",
        String(d.profesionalId || t.profesionalId)),
    cargar(db, eid, "servicios", t.servicioId),
  ]);
  if (!prof || !servicio) {
    throw fallo("not-found", "Falta el servicio o el profesional.");
  }
  const ok = await turnos.reprogramar(db, eid, t.id, {
    prof, servicio, fecha: d.fecha, hora: d.hora, zona: emp.zonaHoraria,
  });
  if (!ok) {
    throw fallo("failed-precondition",
        "Ese horario ya no está libre. Elegí otro.");
  }
  const ms = DateTime.fromISO(`${d.fecha}T${d.hora}`,
      {zone: emp.zonaHoraria}).toMillis();
  const aviso = await avisar(db, eid, emp, t.clienteId,
      `Reprogramamos tu ${sujeto(emp)} de ${servicio.nombre}: ahora es ` +
      `${cuando(emp, ms)} con ${prof.nombre}.`, d.avisar);
  // El horario viejo quedo libre para la lista de espera.
  await espera.notificar(db, eid, emp, t, await phoneIdDe(db, eid));
  return {aviso};
};

const cancelarTurno = async (db, uid, d) => {
  const {eid, emp, yo} = await acceso(db, uid, d);
  const t = await turnoActivo(db, eid, d.turnoId);
  propio(yo, t.profesionalId);
  await db.doc(`empresas/${eid}/turnos/${t.id}`).update({
    estado: "cancelado",
    canceladoAt: FieldValue.serverTimestamp(),
    canceladoPor: "panel",
  });
  const aviso = await avisar(db, eid, emp, t.clienteId,
      `Tuvimos que cancelar tu ${sujeto(emp)} de ${t.servicioNombre} del ` +
      `${cuando(emp, t.inicio.toMillis())}. Escribinos si querés ` +
      "reprogramar.", d.avisar);
  await espera.notificar(db, eid, emp, t, await phoneIdDe(db, eid));
  return {aviso};
};

module.exports = {horariosLibres, crearTurno, reprogramarTurno, cancelarTurno};
